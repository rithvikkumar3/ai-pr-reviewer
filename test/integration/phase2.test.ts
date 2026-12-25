import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import { createPrismaProbe, createQueueProbe } from '../../src/db/readiness.js';
import {
  claimPendingOutboxEvents,
  failOutboxEventAndReview,
} from '../../src/db/repositories/outboxRepository.js';
import { buildServer } from '../../src/http/server.js';
import { RabbitMqProvider } from '../../src/providers/rabbitmq.js';
import { formatUtcDateKey, WebhookService } from '../../src/services/webhook.js';
import { ReviewConsumer, type ReviewProcessor } from '../../src/worker/consumer.js';
import { OutboxPublisher } from '../../src/worker/outbox.js';

const logger = pino({ level: 'silent' });
const WEBHOOK_SECRET = 'integration-test-webhook-secret-123';
const TEST_MAIN_QUEUE = 'reviews.test.main';
const TEST_DLQ_QUEUE = 'reviews.test.dlq';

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

function getTestDbAndQueueUrls(): { databaseUrl: string; rabbitmqUrl: string } {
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

  return {
    databaseUrl: cfg.DATABASE_URL,
    rabbitmqUrl: cfg.RABBITMQ_URL,
  };
}

function signBody(raw: string): string {
  return `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(raw, 'utf8').digest('hex')}`;
}

function makePullRequestPayload(opts: {
  installationId?: number;
  repoId?: number;
  fullName?: string;
  prNumber?: number;
  headSha?: string;
  action?: string;
}) {
  const prNumber = opts.prNumber ?? 42;
  return JSON.stringify({
    action: opts.action ?? 'opened',
    number: prNumber,
    installation: { id: opts.installationId ?? 1001 },
    repository: {
      id: opts.repoId ?? 2001,
      full_name: opts.fullName ?? 'acme/widget',
      default_branch: 'main',
    },
    pull_request: {
      number: prNumber,
      title: `PR #${prNumber}`,
      html_url: `https://github.com/acme/widget/pull/${prNumber}`,
      state: 'open',
      head: { sha: opts.headSha ?? 'abcdef1234567' },
    },
  });
}

async function purgeQueues(rabbitmqUrl: string): Promise<void> {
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

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('Phase 2 integration: webhook, transactional outbox, queue, idempotency', () => {
  let db: DatabaseHandle;
  let queue: RabbitMqProvider;
  let urls: { databaseUrl: string; rabbitmqUrl: string };

  beforeAll(async () => {
    const baseUrls = getTestDbAndQueueUrls();
    const testDatabaseUrl = await prepareTestDatabaseUrl(baseUrls.databaseUrl);
    urls = { databaseUrl: testDatabaseUrl, rabbitmqUrl: baseUrls.rabbitmqUrl };
    db = createDatabase({ databaseUrl: urls.databaseUrl, logger });
    queue = new RabbitMqProvider({
      url: urls.rabbitmqUrl,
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
    await db.prisma.userInstallation.deleteMany();
    await db.prisma.repository.deleteMany();
    await db.prisma.installation.deleteMany();
    await purgeQueues(urls.rabbitmqUrl);
  });

  async function seedEnabledRepo(opts?: {
    installationId?: number;
    repoId?: number;
    fullName?: string;
  }) {
    const installation = await db.prisma.installation.create({
      data: {
        githubInstallationId: BigInt(opts?.installationId ?? 1001),
        accountLogin: 'acme',
        accountType: 'Organization',
      },
    });
    const repo = await db.prisma.repository.create({
      data: {
        installationId: installation.id,
        githubRepoId: BigInt(opts?.repoId ?? 2001),
        fullName: opts?.fullName ?? 'acme/widget',
        defaultBranch: 'main',
        reviewsEnabled: true,
      },
    });
    return { installation, repo };
  }

  it('rejects invalid signatures and processes webhook -> outbox -> RabbitMQ -> worker claim', async () => {
    await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 10,
      logger,
    });
    const app = await buildServer({
      config: { NODE_ENV: 'test', PORT: 3000, RUN_MODE: 'all' },
      logger,
      healthProbes: [createPrismaProbe(db), createQueueProbe(queue)],
      webhookService,
    });

    const raw = makePullRequestPayload({ prNumber: 7, headSha: 'sha1111111' });

    const badSigRes = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': randomUUID(),
        'x-github-event': 'pull_request',
        'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
      },
      payload: raw,
    });
    expect(badSigRes.statusCode).toBe(401);

    const deliveryId = randomUUID();
    const okRes = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': deliveryId,
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signBody(raw),
      },
      payload: raw,
    });
    expect(okRes.statusCode).toBe(202);
    const body = okRes.json<{ outcome: string; reviewId: string }>();
    expect(body.outcome).toBe('queued');

    // Duplicate deliveryId returns 200 without duplicating review or outbox
    const dupRes = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': deliveryId,
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signBody(raw),
      },
      payload: raw,
    });
    expect(dupRes.statusCode).toBe(200);
    expect(dupRes.json()).toEqual({ outcome: 'duplicate' });

    const outbox = new OutboxPublisher({
      prisma: db.prisma,
      queue,
      logger,
      pollIntervalMs: 100,
      maxAttempts: 5,
      retentionDays: 7,
    });
    await outbox.pollOnce();

    const publishedEvent = await db.prisma.outboxEvent.findFirstOrThrow({
      where: { aggregateId: body.reviewId },
    });
    expect(publishedEvent.status).toBe('PUBLISHED');
    expect(publishedEvent.publishedAt).not.toBeNull();

    let processedLeaseVersion = 0;
    const consumerQueue = new RabbitMqProvider({
      url: urls.rabbitmqUrl,
      logger,
      mainQueue: TEST_MAIN_QUEUE,
      dlqQueue: TEST_DLQ_QUEUE,
    });
    const processor: ReviewProcessor = {
      async process(review, ctx) {
        processedLeaseVersion = ctx.leaseVersion;
        await db.prisma.review.update({
          where: { id: review.id },
          data: { status: 'COMPLETED', lockedBy: null, leaseExpiresAt: null },
        });
        return { outcome: 'completed' };
      },
    };
    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue: consumerQueue,
      processor,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
    });
    await consumer.start(1);

    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: body.reviewId } });
      return r?.status === 'COMPLETED';
    });
    expect(processedLeaseVersion).toBe(1);

    await consumer.stop();
    await consumerQueue.close();
    await app.close();
  });

  it('does not double-consume DailyQuota or reset COMPLETED review on different deliveryId for same SHA', async () => {
    await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 5,
      logger,
    });

    const raw = makePullRequestPayload({ prNumber: 12, headSha: 'sameheadsha1' });
    const first = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw),
      rawBody: Buffer.from(raw, 'utf8'),
    });
    expect(first.outcome).toBe('queued');
    if (first.outcome !== 'queued') {
      throw new Error('Expected queued');
    }

    await db.prisma.review.update({
      where: { id: first.reviewId },
      data: { status: 'COMPLETED' },
    });

    const second = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw),
      rawBody: Buffer.from(raw, 'utf8'),
    });
    expect(second).toEqual({ outcome: 'already_exists', reviewId: first.reviewId });

    const quota = await db.prisma.dailyQuota.findUniqueOrThrow({
      where: { dateKey: formatUtcDateKey() },
    });
    expect(quota.count).toBe(1);

    const review = await db.prisma.review.findUniqueOrThrow({ where: { id: first.reviewId } });
    expect(review.status).toBe('COMPLETED');
    const outboxCount = await db.prisma.outboxEvent.count({
      where: { aggregateId: first.reviewId },
    });
    expect(outboxCount).toBe(1);
  });

  it('rolls back webhook delivery, review, and quota when the database transaction fails', async () => {
    await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 5,
      logger,
    });

    // Simulate a DB failure inside the transaction by intercepting $transaction
    const failingPrisma = new Proxy(db.prisma, {
      get(target, prop) {
        if (prop === '$transaction') {
          return async (cb: (tx: unknown) => Promise<unknown>) => {
            return target.$transaction(async (tx) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp) {
                  if (txProp === 'outboxEvent') {
                    return {
                      create: () => Promise.reject(new Error('Simulated DB outbox insert failure')),
                    };
                  }
                  return Reflect.get(txTarget, txProp) as unknown;
                },
              });
              return cb(wrappedTx);
            });
          };
        }
        return Reflect.get(target, prop) as unknown;
      },
    });

    const failingService = new WebhookService({
      prisma: failingPrisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 5,
      logger,
    });

    const deliveryId = randomUUID();
    const raw = makePullRequestPayload({ prNumber: 99, headSha: 'rollbacksha1' });

    await expect(
      failingService.handleWebhook({
        deliveryId,
        event: 'pull_request',
        signature: signBody(raw),
        rawBody: Buffer.from(raw, 'utf8'),
      }),
    ).rejects.toThrow('Simulated DB outbox insert failure');

    expect(await db.prisma.webhookDelivery.count({ where: { deliveryId } })).toBe(0);
    expect(await db.prisma.review.count()).toBe(0);
    expect(await db.prisma.dailyQuota.count()).toBe(0);

    // Retry with same deliveryId succeeds once DB recovers
    const retryResult = await webhookService.handleWebhook({
      deliveryId,
      event: 'pull_request',
      signature: signBody(raw),
      rawBody: Buffer.from(raw, 'utf8'),
    });
    expect(retryResult.outcome).toBe('queued');
  });

  it('enforces global MAX_REVIEWS_PER_DAY strictly under concurrent webhook requests', async () => {
    await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 2,
      logger,
    });

    const outcomes = await Promise.all(
      [1, 2, 3, 4, 5].map((prNumber) => {
        const raw = makePullRequestPayload({ prNumber, headSha: `sha-${prNumber}-abc` });
        return webhookService.handleWebhook({
          deliveryId: randomUUID(),
          event: 'pull_request',
          signature: signBody(raw),
          rawBody: Buffer.from(raw, 'utf8'),
        });
      }),
    );

    const queued = outcomes.filter((o) => o.outcome === 'queued');
    const skipped = outcomes.filter((o) => o.outcome === 'skipped');
    expect(queued).toHaveLength(2);
    expect(skipped).toHaveLength(3);

    const quota = await db.prisma.dailyQuota.findUniqueOrThrow({
      where: { dateKey: formatUtcDateKey() },
    });
    expect(quota.count).toBe(2);
    expect(await db.prisma.outboxEvent.count()).toBe(2);
  });

  it('recovers from outbox crash after publish and prevents concurrent duplicate job execution', async () => {
    await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 10,
      logger,
    });

    const raw = makePullRequestPayload({ prNumber: 55, headSha: 'concurrsha55' });
    const res = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw),
      rawBody: Buffer.from(raw, 'utf8'),
    });
    if (res.outcome !== 'queued') {
      throw new Error('Expected queued');
    }

    // Publisher 1 claims with short lease, publishes to RabbitMQ, and "crashes" before markOutboxPublished
    const claimed = await claimPendingOutboxEvents(db.prisma, {
      publisherId: 'crashed-publisher',
      leaseMs: 50,
      limit: 10,
    });
    expect(claimed).toHaveLength(1);
    await queue.publishReviewRequested({
      reviewId: res.reviewId,
      outboxEventId: claimed[0]!.id,
    });

    // Wait for lease to expire, then Publisher 2 reclaims and publishes a duplicate message
    await new Promise((resolve) => setTimeout(resolve, 100));
    const publisher2 = new OutboxPublisher({
      prisma: db.prisma,
      queue,
      logger,
      pollIntervalMs: 100,
      maxAttempts: 5,
      retentionDays: 7,
      publisherId: 'healthy-publisher',
    });
    const count2 = await publisher2.pollOnce();
    expect(count2).toBe(1);

    // Two messages are now in RabbitMQ; two concurrent consumers race on them
    let executionCount = 0;
    const processor: ReviewProcessor = {
      async process(review) {
        executionCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 150));
        await db.prisma.review.update({
          where: { id: review.id },
          data: { status: 'COMPLETED', lockedBy: null, leaseExpiresAt: null },
        });
        return { outcome: 'completed' };
      },
    };

    const q1 = new RabbitMqProvider({
      url: urls.rabbitmqUrl,
      logger,
      mainQueue: TEST_MAIN_QUEUE,
      dlqQueue: TEST_DLQ_QUEUE,
    });
    const q2 = new RabbitMqProvider({
      url: urls.rabbitmqUrl,
      logger,
      mainQueue: TEST_MAIN_QUEUE,
      dlqQueue: TEST_DLQ_QUEUE,
    });
    const c1 = new ReviewConsumer({
      prisma: db.prisma,
      queue: q1,
      processor,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
      workerId: 'worker-1',
    });
    const c2 = new ReviewConsumer({
      prisma: db.prisma,
      queue: q2,
      processor,
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
      workerId: 'worker-2',
    });

    await Promise.all([c1.start(1), c2.start(1)]);
    await waitForCondition(async () => {
      const r = await db.prisma.review.findUnique({ where: { id: res.reviewId } });
      return r?.status === 'COMPLETED';
    });
    // Give second message a moment to be processed/acked
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(executionCount).toBe(1);

    await c1.stop();
    await c2.stop();
    await q1.close();
    await q2.close();
  });

  it('reconciles early RETRY_WAIT delivery via outbox and handles superseding & outbox permanent failure', async () => {
    const { repo } = await seedEnabledRepo();
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: WEBHOOK_SECRET,
      maxReviewsPerDay: 10,
      logger,
    });

    const raw1 = makePullRequestPayload({ prNumber: 77, headSha: 'oldsha77' });
    const res1 = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw1),
      rawBody: Buffer.from(raw1, 'utf8'),
    });
    if (res1.outcome !== 'queued') {
      throw new Error('Expected queued');
    }

    // Put review1 into RETRY_WAIT in the future and clear pending outbox events
    await db.prisma.outboxEvent.updateMany({
      where: { aggregateId: res1.reviewId },
      data: { status: 'PUBLISHED', publishedAt: new Date() },
    });
    await db.prisma.review.update({
      where: { id: res1.reviewId },
      data: {
        status: 'RETRY_WAIT',
        nextAttemptAt: new Date(Date.now() + 60_000),
      },
    });

    const consumer = new ReviewConsumer({
      prisma: db.prisma,
      queue,
      processor: {
        process: () => Promise.resolve({ outcome: 'completed' }),
      },
      logger,
      leaseMs: 30_000,
      maxJobAttempts: 3,
    });
    await consumer.handleMessage({
      reviewId: res1.reviewId,
      outboxEventId: randomUUID(),
    });

    const reconciledOutbox = await db.prisma.outboxEvent.findFirst({
      where: { aggregateId: res1.reviewId, status: 'PENDING' },
    });
    expect(reconciledOutbox).not.toBeNull();

    // New head SHA supersedes the older review
    const raw2 = makePullRequestPayload({
      action: 'synchronize',
      prNumber: 77,
      headSha: 'newsha77',
    });
    const res2 = await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'pull_request',
      signature: signBody(raw2),
      rawBody: Buffer.from(raw2, 'utf8'),
    });
    expect(res2.outcome).toBe('queued');

    const oldReview = await db.prisma.review.findUniqueOrThrow({ where: { id: res1.reviewId } });
    expect(oldReview.status).toBe('SUPERSEDED');

    // Outbox failure policy marks both OutboxEvent and Review as FAILED
    if (res2.outcome === 'queued') {
      const claimed = await claimPendingOutboxEvents(db.prisma, {
        publisherId: 'pub-fail',
        leaseMs: 10_000,
        limit: 10,
      });
      const event2 = claimed.find((e) => e.aggregateId === res2.reviewId);
      expect(event2).toBeDefined();
      await failOutboxEventAndReview(db.prisma, {
        id: event2!.id,
        lockedBy: event2!.lockedBy,
        claimVersion: event2!.claimVersion,
        aggregateType: event2!.aggregateType,
        aggregateId: event2!.aggregateId,
        lastError: 'Max attempts reached',
      });
      const failedReview = await db.prisma.review.findUniqueOrThrow({
        where: { id: res2.reviewId },
      });
      expect(failedReview.status).toBe('FAILED');
      expect(failedReview.error).toContain('Outbox publish failed');
    }

    // Installation deletion disables repo and removes it cleanly
    const delPayload = JSON.stringify({
      action: 'deleted',
      installation: { id: 1001, account: { login: 'acme', type: 'Organization' } },
    });
    await webhookService.handleWebhook({
      deliveryId: randomUUID(),
      event: 'installation',
      signature: signBody(delPayload),
      rawBody: Buffer.from(delPayload, 'utf8'),
    });
    const updatedRepo = await db.prisma.repository.findUniqueOrThrow({ where: { id: repo.id } });
    expect(updatedRepo.reviewsEnabled).toBe(false);
    expect(updatedRepo.removedAt).not.toBeNull();
  });
});
