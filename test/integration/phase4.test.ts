import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import { Client } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import {
  claimReviewForProcessing,
  completeReviewAtomically,
  saveGitHubReviewId,
} from '../../src/db/repositories/reviewRepository.js';
import type { GitHubProvider } from '../../src/providers/interfaces.js';
import { OpenAiCompatibleLlmProvider, type OpenAiChatClient } from '../../src/providers/llm.js';
import { RabbitMqProvider } from '../../src/providers/rabbitmq.js';
import { ReviewService } from '../../src/services/review.js';
import { WebhookService } from '../../src/services/webhook.js';
import { ReviewConsumer } from '../../src/worker/consumer.js';
import { OutboxPublisher } from '../../src/worker/outbox.js';
import { RecoveryService } from '../../src/worker/recovery.js';

const logger = pino({ level: 'silent' });
const WEBHOOK_SECRET = 'phase4-integration-webhook-secret';
const TEST_MAIN_QUEUE = 'reviews.test.phase4.main';
const TEST_DLQ_QUEUE = 'reviews.test.phase4.dlq';

async function prepareTestDatabaseUrl(baseUrl: string): Promise<string> {
  if (process.env.CI === 'true') {
    return baseUrl;
  }

  const parsed = new URL(baseUrl);
  const testDbName = 'ai_pr_reviewer_test';
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = '/postgres';

  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [testDbName]);
    if (exists.rowCount === 0) {
      await client.query(`CREATE DATABASE ${testDbName}`);
    }
  } finally {
    await client.end();
  }

  parsed.pathname = `/${testDbName}`;
  const testUrl = parsed.toString();
  execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: testUrl },
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });
  return testUrl;
}

function getBaseUrls(): { databaseUrl: string; rabbitmqUrl: string } {
  const cfg = loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    APP_BASE_URL: 'http://localhost:3000',
    RUN_MODE: 'all',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ai_pr_reviewer',
    RABBITMQ_URL: process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672',
    GITHUB_APP_ID: '123',
    GITHUB_PRIVATE_KEY: 'key',
    GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
    GITHUB_CLIENT_ID: 'cid',
    GITHUB_CLIENT_SECRET: 'csec',
    SESSION_SECRET: '0123456789abcdef0123456789abcdef',
    LLM_PRIMARY_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    LLM_PRIMARY_API_KEY: 'k1',
    LLM_PRIMARY_MODEL: 'gemini-3.5-flash-lite',
    LLM_FALLBACK_BASE_URL: 'https://api.groq.com/openai/v1',
    LLM_FALLBACK_API_KEY: 'k2',
    LLM_FALLBACK_MODEL: 'openai/gpt-oss-20b',
  });
  return { databaseUrl: cfg.DATABASE_URL, rabbitmqUrl: cfg.RABBITMQ_URL };
}

async function purgeTestQueues(rabbitmqUrl: string): Promise<void> {
  const amqp = await import('amqplib');
  const conn = await amqp.default.connect(rabbitmqUrl);
  try {
    const ch = await conn.createChannel();
    await ch.assertQueue(TEST_MAIN_QUEUE, { durable: true });
    await ch.assertQueue(TEST_DLQ_QUEUE, { durable: true });
    await ch.purgeQueue(TEST_MAIN_QUEUE);
    await ch.purgeQueue(TEST_DLQ_QUEUE);
    await ch.close();
  } finally {
    await conn.close();
  }
}

async function readDlqMessages(rabbitmqUrl: string): Promise<Array<Record<string, unknown>>> {
  const amqp = await import('amqplib');
  const conn = await amqp.default.connect(rabbitmqUrl);
  try {
    const ch = await conn.createChannel();
    await ch.assertQueue(TEST_DLQ_QUEUE, { durable: true });
    const messages: Array<Record<string, unknown>> = [];
    while (true) {
      const msg = await ch.get(TEST_DLQ_QUEUE, { noAck: true });
      if (!msg) {
        break;
      }
      messages.push(JSON.parse(msg.content.toString('utf8')) as Record<string, unknown>);
    }
    await ch.close();
    return messages;
  } finally {
    await conn.close();
  }
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 6_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function signBody(raw: string): string {
  return `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(raw, 'utf8').digest('hex')}`;
}

describe('Phase 4 integration: retries, DLQ, recovery, fallback, failure handling', () => {
  let db: DatabaseHandle;
  let queue: RabbitMqProvider;
  let rabbitmqUrl: string;

  beforeAll(async () => {
    const base = getBaseUrls();
    const testDbUrl = await prepareTestDatabaseUrl(base.databaseUrl);
    rabbitmqUrl = base.rabbitmqUrl;
    db = createDatabase({ databaseUrl: testDbUrl, logger });
    queue = new RabbitMqProvider({
      url: rabbitmqUrl,
      logger,
      mainQueue: TEST_MAIN_QUEUE,
      dlqQueue: TEST_DLQ_QUEUE,
    });
    await queue.connect();
  }, 20_000);

  afterAll(async () => {
    await queue.close();
    await db.close();
  });

  beforeEach(async () => {
    await db.prisma.finding.deleteMany();
    await db.prisma.outboxEvent.deleteMany();
    await db.prisma.review.deleteMany();
    await db.prisma.webhookDelivery.deleteMany();
    await db.prisma.dailyQuota.deleteMany();
    await db.prisma.repository.deleteMany();
    await db.prisma.installation.deleteMany();
    await purgeTestQueues(rabbitmqUrl);
  });

  async function enqueueViaWebhook(prNumber: number, headSha: string): Promise<string> {
    const inst = await db.prisma.installation.upsert({
      where: { githubInstallationId: BigInt(1001) },
      create: {
        githubInstallationId: BigInt(1001),
        accountLogin: 'acme',
        accountType: 'Organization',
      },
      update: {},
    });
    await db.prisma.repository.upsert({
      where: { githubRepoId: BigInt(2001) },
      create: {
        installationId: inst.id,
        githubRepoId: BigInt(2001),
        fullName: 'acme/widget',
        defaultBranch: 'main',
        reviewsEnabled: true,
      },
      update: { reviewsEnabled: true, removedAt: null },
    });

    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 50,
      logger,
    });

    const raw = JSON.stringify({
      action: 'opened',
      number: prNumber,
      installation: { id: 1001 },
      repository: { id: 2001, full_name: 'acme/widget', default_branch: 'main' },
      pull_request: {
        number: prNumber,
        title: `PR #${prNumber}`,
        html_url: `https://github.com/acme/widget/pull/${prNumber}`,
        state: 'open',
        head: { sha: headSha },
      },
    });

    const res = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw),
      rawBody: Buffer.from(raw, 'utf8'),
    });
    if (res.outcome !== 'queued') {
      throw new Error(`Expected queued, got ${res.outcome}`);
    }
    return res.reviewId;
  }

  function createMockGitHub(headSha: string): {
    provider: GitHubProvider;
    createdCount: () => number;
  } {
    let created = 0;
    const provider: GitHubProvider = {
      getPullRequest: () =>
        Promise.resolve({
          number: 1,
          title: 'PR',
          body: '',
          htmlUrl: 'https://github.com/acme/widget/pull/1',
          state: 'open',
          headSha,
        }),
      listPullRequestFiles: () =>
        Promise.resolve([
          {
            filename: 'src/app.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
          },
        ]),
      listPullRequestReviews: () => Promise.resolve([]),
      createPullRequestReview: () => {
        created += 1;
        return Promise.resolve({ id: BigInt(5000 + created) });
      },
    };
    return { provider, createdCount: () => created };
  }

  it('recovers from primary LLM failure via fallback through webhook -> outbox -> worker', async () => {
    const reviewId = await enqueueViaWebhook(10, 'fallbacksha10');
    const gh = createMockGitHub('fallbacksha10');

    const llm = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 1,
      logger,
      sleepFn: () => Promise.resolve(),
      clientFactory: (ep): OpenAiChatClient => ({
        chat: {
          completions: {
            create: () => {
              if (ep.model === 'gemini-3.5-flash-lite') {
                return Promise.reject(
                  new OpenAI.APIError(
                    503,
                    { message: 'Gemini down' },
                    'Gemini down',
                    new Headers(),
                  ),
                );
              }
              return Promise.resolve({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        summary: 'Fallback review succeeded.',
                        findings: [],
                      }),
                    },
                  },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 15 },
              });
            },
          },
        },
      }),
    });

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outbox = new OutboxPublisher({
      prisma: db.prisma,
      queue,
      logger,
      pollIntervalMs: 50,
      maxAttempts: 5,
      retentionDays: 7,
    });
    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue,
      processor: service,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
      computeRetryDelayMs: () => 50,
    });

    outbox.start();
    await consumer.start(1);

    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: reviewId } });
      return r?.status === 'COMPLETED';
    });

    const review = await db.prisma.review.findUniqueOrThrow({ where: { id: reviewId } });
    expect(review.model).toBe('openai/gpt-oss-20b');
    expect(review.attempts).toBe(1);
    expect(gh.createdCount()).toBe(1);

    await outbox.stop();
    await consumer.stop();
  });

  it('transitions transient job failure to RETRY_WAIT via outbox and completes on second attempt', async () => {
    const reviewId = await enqueueViaWebhook(11, 'retrysha11');
    const gh = createMockGitHub('retrysha11');
    let llmRound = 0;

    const llm = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 0,
      logger,
      sleepFn: () => Promise.resolve(),
      clientFactory: (): OpenAiChatClient => ({
        chat: {
          completions: {
            create: () => {
              llmRound += 1;
              // First job attempt: both primary & fallback fail with 503
              if (llmRound <= 2) {
                return Promise.reject(
                  new OpenAI.APIError(
                    503,
                    { message: 'Temporary outage' },
                    'Temporary outage',
                    new Headers(),
                  ),
                );
              }
              return Promise.resolve({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        summary: 'Succeeded on retry.',
                        findings: [],
                      }),
                    },
                  },
                ],
                usage: { prompt_tokens: 40, completion_tokens: 10 },
              });
            },
          },
        },
      }),
    });

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outbox = new OutboxPublisher({
      prisma: db.prisma,
      queue,
      logger,
      pollIntervalMs: 40,
      maxAttempts: 5,
      retentionDays: 7,
    });
    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue,
      processor: service,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
      computeRetryDelayMs: () => 80,
    });

    outbox.start();
    await consumer.start(1);

    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: reviewId } });
      return r?.status === 'COMPLETED';
    });

    const review = await db.prisma.review.findUniqueOrThrow({ where: { id: reviewId } });
    expect(review.attempts).toBe(2);
    expect(review.leaseVersion).toBe(2);
    expect(gh.createdCount()).toBe(1);

    await outbox.stop();
    await consumer.stop();
  });

  it('marks review FAILED authoritatively and sends best-effort DLQ message after exhausting retries', async () => {
    const reviewId = await enqueueViaWebhook(12, 'dlqsha12');
    const gh = createMockGitHub('dlqsha12');

    const llm = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 0,
      logger,
      sleepFn: () => Promise.resolve(),
      clientFactory: (): OpenAiChatClient => ({
        chat: {
          completions: {
            create: () =>
              Promise.reject(
                new OpenAI.APIError(503, { message: 'Still down' }, 'Still down', new Headers()),
              ),
          },
        },
      }),
    });

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outbox = new OutboxPublisher({
      prisma: db.prisma,
      queue,
      logger,
      pollIntervalMs: 40,
      maxAttempts: 5,
      retentionDays: 7,
    });
    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue,
      processor: service,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 2,
      computeRetryDelayMs: () => 50,
    });

    outbox.start();
    await consumer.start(1);

    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: reviewId } });
      return r?.status === 'FAILED';
    });

    const review = await db.prisma.review.findUniqueOrThrow({ where: { id: reviewId } });
    expect(review.attempts).toBe(2);
    expect(review.error).toContain('Still down');

    await waitForCondition(async () => {
      const dlq = await readDlqMessages(rabbitmqUrl);
      if (dlq.length > 0) {
        expect(dlq[0]!.reviewId).toBe(reviewId);
        expect(String(dlq[0]!.reason)).toContain('Still down');
        return true;
      }
      return false;
    });

    await outbox.stop();
    await consumer.stop();
  });

  it('reclaims only expired worker leases in RecoveryService and blocks stale worker mutations', async () => {
    const expiredReviewId = await enqueueViaWebhook(20, 'expiredsha20');
    const healthyReviewId = await enqueueViaWebhook(21, 'healthysha21');
    const exhaustedReviewId = await enqueueViaWebhook(22, 'exhaustedsha22');

    const claimedExpired = await claimReviewForProcessing(db.prisma, {
      reviewId: expiredReviewId,
      workerId: 'dead-worker',
      leaseMs: 30_000,
    });
    const claimedHealthy = await claimReviewForProcessing(db.prisma, {
      reviewId: healthyReviewId,
      workerId: 'healthy-worker',
      leaseMs: 60_000,
    });
    const claimedExhausted = await claimReviewForProcessing(db.prisma, {
      reviewId: exhaustedReviewId,
      workerId: 'dead-worker-2',
      leaseMs: 30_000,
    });
    expect(claimedExpired).not.toBeNull();
    expect(claimedHealthy).not.toBeNull();
    expect(claimedExhausted).not.toBeNull();

    // Expire two leases and set exhaustedReview attempts = maxJobAttempts (3)
    const past = new Date(Date.now() - 10_000);
    await db.prisma.review.update({
      where: { id: expiredReviewId },
      data: { leaseExpiresAt: past },
    });
    await db.prisma.review.update({
      where: { id: exhaustedReviewId },
      data: { leaseExpiresAt: past, attempts: 3 },
    });

    const recovery = new RecoveryService({
      prisma: db.prisma,
      queue,
      logger,
      intervalMs: 60_000,
      maxJobAttempts: 3,
      retryDelayMs: 0,
    });

    const recovered = await recovery.recoverOnce();
    expect(recovered).toHaveLength(2);
    expect(recovered.find((r) => r.reviewId === expiredReviewId)?.outcome).toBe('requeued');
    expect(recovered.find((r) => r.reviewId === exhaustedReviewId)?.outcome).toBe('failed');

    // Healthy active lease was NOT touched
    const healthyAfter = await db.prisma.review.findUniqueOrThrow({
      where: { id: healthyReviewId },
    });
    expect(healthyAfter.status).toBe('PROCESSING');
    expect(healthyAfter.lockedBy).toBe('healthy-worker');
    expect(healthyAfter.leaseVersion).toBe(1);

    // Exhausted review transitioned to FAILED + DLQ notification sent
    const exhaustedAfter = await db.prisma.review.findUniqueOrThrow({
      where: { id: exhaustedReviewId },
    });
    expect(exhaustedAfter.status).toBe('FAILED');
    const dlq = await readDlqMessages(rabbitmqUrl);
    expect(dlq.some((m) => m.reviewId === exhaustedReviewId)).toBe(true);

    // New worker claims the reclaimed expired review (leaseVersion = 2)
    const reclaimedByHealthy = await claimReviewForProcessing(db.prisma, {
      reviewId: expiredReviewId,
      workerId: 'new-worker',
      leaseMs: 30_000,
    });
    expect(reclaimedByHealthy).not.toBeNull();
    expect(reclaimedByHealthy!.leaseVersion).toBe(2);

    // Stale original worker (leaseVersion = 1) is fenced out from saving ID or completing
    const staleSaved = await saveGitHubReviewId(db.prisma, {
      reviewId: expiredReviewId,
      workerId: 'dead-worker',
      leaseVersion: claimedExpired!.leaseVersion,
      githubReviewId: BigInt(999),
    });
    expect(staleSaved).toBe(false);

    const staleCompleted = await completeReviewAtomically(db.prisma, {
      reviewId: expiredReviewId,
      workerId: 'dead-worker',
      leaseVersion: claimedExpired!.leaseVersion,
      model: 'gemini-3.5-flash-lite',
      promptVersion: 'v1',
      inputTokens: 10,
      outputTokens: 10,
      latencyMs: 50,
      summary: 'Stale summary',
      skippedFiles: [],
      githubReviewId: null,
      findings: [],
    });
    expect(staleCompleted).toBe(false);
  });

  it('marks review FAILED immediately on non-retryable error even when DLQ publish fails', async () => {
    const reviewId = await enqueueViaWebhook(25, 'nonretrysha25');
    const gh = createMockGitHub('nonretrysha25');

    const llm = new OpenAiCompatibleLlmProvider({
      primary: {
        baseUrl: 'https://primary.test/v1/',
        apiKey: 'k1',
        model: 'gemini-3.5-flash-lite',
      },
      fallback: {
        baseUrl: 'https://fallback.test/v1',
        apiKey: 'k2',
        model: 'openai/gpt-oss-20b',
      },
      timeoutMs: 5_000,
      maxRetriesPerProvider: 2,
      logger,
      sleepFn: () => Promise.resolve(),
      clientFactory: (): OpenAiChatClient => ({
        chat: {
          completions: {
            create: () =>
              Promise.reject(
                new OpenAI.APIError(
                  400,
                  { message: 'Invalid schema request' },
                  'Invalid schema request',
                  new Headers(),
                ),
              ),
          },
        },
      }),
    });

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    // Wrap queue so publishDlq throws, proving Postgres FAILED remains authoritative
    const flakyDlqQueue = {
      connect: () => queue.connect(),
      publishReviewRequested: (p: { reviewId: string; outboxEventId: string }) =>
        queue.publishReviewRequested(p),
      publishDlq: () => Promise.reject(new Error('DLQ broker channel down')),
      consumeReviewRequested: (
        h: (p: { reviewId: string; outboxEventId: string }) => Promise<void>,
        o?: { prefetch?: number },
      ) => queue.consumeReviewRequested(h, o),
      stopConsuming: () => queue.stopConsuming(),
      isHealthy: () => queue.isHealthy(),
      close: () => queue.close(),
    };

    const outbox = new OutboxPublisher({
      prisma: db.prisma,
      queue: flakyDlqQueue,
      logger,
      pollIntervalMs: 40,
      maxAttempts: 5,
      retentionDays: 7,
    });
    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue: flakyDlqQueue,
      processor: service,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 5,
    });

    outbox.start();
    await consumer.start(1);

    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: reviewId } });
      return r?.status === 'FAILED';
    });

    const review = await db.prisma.review.findUniqueOrThrow({ where: { id: reviewId } });
    expect(review.attempts).toBe(1);
    expect(review.error).toContain('Invalid schema request');

    await outbox.stop();
    await consumer.stop();
  });
});
