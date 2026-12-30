import { execFileSync } from 'node:child_process';
import { Client } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import { claimReviewForProcessing } from '../../src/db/repositories/reviewRepository.js';
import type {
  GitHubInlineComment,
  GitHubProvider,
  GitHubPullRequest,
  GitHubPullRequestReview,
  LLMProvider,
} from '../../src/providers/interfaces.js';
import type { PrFileInput } from '../../src/services/diff.js';
import { ReviewService, buildReviewMarker } from '../../src/services/review.js';

const logger = pino({ level: 'silent' });

function getDatabaseUrl(): string {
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
    GITHUB_WEBHOOK_SECRET: 'secret-123456789012345',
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
  return cfg.DATABASE_URL;
}

describe('Phase 3 integration: ReviewService, diff handling, idempotent GitHub posting, staleness', () => {
  let db: DatabaseHandle;

  beforeAll(async () => {
    const baseUrl = getDatabaseUrl();
    let testUrl = baseUrl;
    if (process.env.CI !== 'true') {
      const parsed = new URL(baseUrl);
      const testDbName = 'ai_pr_reviewer_test';
      const adminUrl = new URL(baseUrl);
      adminUrl.pathname = '/postgres';
      const client = new Client({ connectionString: adminUrl.toString() });
      await client.connect();
      try {
        const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [
          testDbName,
        ]);
        if (exists.rowCount === 0) {
          await client.query(`CREATE DATABASE ${testDbName}`);
        }
      } finally {
        await client.end();
      }
      parsed.pathname = `/${testDbName}`;
      testUrl = parsed.toString();
      execFileSync('npx', ['prisma', 'migrate', 'deploy'], {
        env: { ...process.env, DATABASE_URL: testUrl },
        shell: process.platform === 'win32',
        stdio: 'pipe',
      });
    }
    db = createDatabase({ databaseUrl: testUrl, logger });
  }, 20_000);

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.prisma.finding.deleteMany();
    await db.prisma.outboxEvent.deleteMany();
    await db.prisma.review.deleteMany();
    await db.prisma.repository.deleteMany();
    await db.prisma.installation.deleteMany();
  });

  async function seedQueuedReview(headSha = 'headsha123456') {
    const inst = await db.prisma.installation.create({
      data: {
        githubInstallationId: BigInt(1001),
        accountLogin: 'acme',
        accountType: 'Organization',
      },
    });
    const repo = await db.prisma.repository.create({
      data: {
        installationId: inst.id,
        githubRepoId: BigInt(2001),
        fullName: 'acme/widget',
        defaultBranch: 'main',
        reviewsEnabled: true,
      },
    });
    const review = await db.prisma.review.create({
      data: {
        repositoryId: repo.id,
        prNumber: 42,
        prTitle: 'Fix auth check',
        prUrl: 'https://github.com/acme/widget/pull/42',
        headSha,
        status: 'QUEUED',
      },
    });
    return { inst, repo, review };
  }

  function createMockGitHub(opts?: {
    pr?: Partial<GitHubPullRequest>;
    files?: PrFileInput[];
    existingReviews?: GitHubPullRequestReview[];
    onGetPr?: (callNumber: number) => Partial<GitHubPullRequest>;
    onCreateReview?: (params: {
      body: string;
      comments: GitHubInlineComment[];
    }) => Promise<{ id: bigint }>;
  }): {
    provider: GitHubProvider;
    postedReviews: Array<{ body: string; comments: GitHubInlineComment[]; commitId: string }>;
  } {
    let getPrCalls = 0;
    const postedReviews: Array<{
      body: string;
      comments: GitHubInlineComment[];
      commitId: string;
    }> = [];
    const storedReviews: GitHubPullRequestReview[] = [...(opts?.existingReviews ?? [])];

    const provider: GitHubProvider = {
      getPullRequest: () => {
        getPrCalls += 1;
        const dynamic = opts?.onGetPr ? opts.onGetPr(getPrCalls) : {};
        return Promise.resolve({
          number: 42,
          title: 'Fix auth check',
          body: 'Please review',
          htmlUrl: 'https://github.com/acme/widget/pull/42',
          state: 'open',
          headSha: 'headsha123456',
          ...opts?.pr,
          ...dynamic,
        });
      },
      listPullRequestFiles: () =>
        Promise.resolve(
          opts?.files ?? [
            {
              filename: 'package-lock.json',
              status: 'modified',
              additions: 50,
              deletions: 50,
              changes: 100,
              patch: '@@ -1,1 +1,1 @@\n-a\n+b',
            },
            {
              filename: 'src/auth.ts',
              status: 'modified',
              additions: 2,
              deletions: 0,
              changes: 2,
              patch:
                '@@ -10,2 +10,4 @@ export function check() {\n const ok = true;\n+const token = getToken();\n+if (!token) return false;\n return ok;',
            },
          ],
        ),
      listPullRequestReviews: () => Promise.resolve([...storedReviews]),
      createPullRequestReview: async (params) => {
        postedReviews.push({
          body: params.body,
          comments: params.comments,
          commitId: params.commitId,
        });
        if (opts?.onCreateReview) {
          return opts.onCreateReview({ body: params.body, comments: params.comments });
        }
        const id = BigInt(9001 + postedReviews.length);
        storedReviews.push({
          id,
          body: params.body,
          userLogin: 'ai-pr-reviewer[bot]',
          userType: 'Bot',
        });
        return { id };
      },
    };

    return { provider, postedReviews };
  }

  it('posts inline comments only on diff lines, puts rest in summary, and persists findings atomically', async () => {
    const { review } = await seedQueuedReview('headsha123456');
    const claimed = await claimReviewForProcessing(db.prisma, {
      reviewId: review.id,
      workerId: 'w-1',
      leaseMs: 30_000,
    });
    expect(claimed).not.toBeNull();

    const gh = createMockGitHub();
    const llm: LLMProvider = {
      reviewDiff: () =>
        Promise.resolve({
          model: 'gemini-3.5-flash-lite',
          providerRole: 'primary',
          inputTokens: 300,
          outputTokens: 80,
          output: {
            summary: 'Found a missing check and a general architecture note.',
            findings: [
              {
                file: 'src/auth.ts',
                line: 11, // exists in diff
                side: 'RIGHT',
                severity: 'HIGH',
                category: 'security',
                explanation: 'Token is not validated.',
                suggestion: 'Verify JWT signature before accepting.',
              },
              {
                file: 'src/auth.ts',
                line: 999, // outside diff -> must go to summary, NOT inline
                side: 'RIGHT',
                severity: 'LOW',
                category: 'bug',
                explanation: 'Out-of-diff line reference.',
                suggestion: null,
              },
            ],
          },
        }),
    };

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outcome = await service.process(claimed!, {
      workerId: 'w-1',
      leaseVersion: claimed!.leaseVersion,
      logger,
      ensureOwnership: () => Promise.resolve(true),
    });

    expect(outcome).toEqual({ outcome: 'completed' });
    expect(gh.postedReviews).toHaveLength(1);
    expect(gh.postedReviews[0]!.comments).toHaveLength(1);
    expect(gh.postedReviews[0]!.comments[0]!.line).toBe(11);
    expect(gh.postedReviews[0]!.body).toContain('Out-of-diff line reference');
    expect(gh.postedReviews[0]!.body).toContain('package-lock.json');
    expect(gh.postedReviews[0]!.body).toContain(buildReviewMarker(review.id, 'headsha123456'));

    const saved = await db.prisma.review.findUniqueOrThrow({
      where: { id: review.id },
      include: { findings: true },
    });
    expect(saved.status).toBe('COMPLETED');
    expect(saved.githubReviewId).toBe(BigInt(9002));
    expect(saved.model).toBe('gemini-3.5-flash-lite');
    expect(saved.findings).toHaveLength(2);
    expect(saved.findings.find((f) => f.line === 11)?.inDiff).toBe(true);
    expect(saved.findings.find((f) => f.line === 999)?.inDiff).toBe(false);
  });

  it('recovers via deterministic marker without duplicate posting after crash before saving githubReviewId', async () => {
    const { review } = await seedQueuedReview('crashsha123456');
    const marker = buildReviewMarker(review.id, 'crashsha123456');

    const gh = createMockGitHub({
      pr: { headSha: 'crashsha123456' },
      existingReviews: [
        {
          id: BigInt(100),
          body: 'Human comment',
          userLogin: 'alice',
          userType: 'User',
        },
        {
          id: BigInt(77777),
          body: `Previous post before crash\n${marker}`,
          userLogin: 'ai-pr-reviewer[bot]',
          userType: 'Bot',
        },
      ],
    });

    const llm: LLMProvider = {
      reviewDiff: () =>
        Promise.resolve({
          model: 'gemini-3.5-flash-lite',
          providerRole: 'primary',
          inputTokens: 100,
          outputTokens: 20,
          output: { summary: 'No issues.', findings: [] },
        }),
    };

    const claimed = await claimReviewForProcessing(db.prisma, {
      reviewId: review.id,
      workerId: 'w-retry',
      leaseMs: 30_000,
    });

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outcome = await service.process(claimed!, {
      workerId: 'w-retry',
      leaseVersion: claimed!.leaseVersion,
      logger,
      ensureOwnership: () => Promise.resolve(true),
    });

    expect(outcome).toEqual({ outcome: 'completed' });
    expect(gh.postedReviews).toHaveLength(0); // Adopted existing review via marker!

    const saved = await db.prisma.review.findUniqueOrThrow({ where: { id: review.id } });
    expect(saved.status).toBe('COMPLETED');
    expect(saved.githubReviewId).toBe(BigInt(77777));
  });

  it('aborts and marks SUPERSEDED without posting if PR head SHA changes during LLM processing', async () => {
    const { review } = await seedQueuedReview('initialsha123');
    const claimed = await claimReviewForProcessing(db.prisma, {
      reviewId: review.id,
      workerId: 'w-stale',
      leaseMs: 30_000,
    });

    const gh = createMockGitHub({
      onGetPr: (callNumber) =>
        callNumber === 1 ? { headSha: 'initialsha123' } : { headSha: 'newersha999' },
    });

    const llm: LLMProvider = {
      reviewDiff: () =>
        Promise.resolve({
          model: 'gemini-3.5-flash-lite',
          providerRole: 'primary',
          inputTokens: 100,
          outputTokens: 20,
          output: { summary: 'Should not be posted.', findings: [] },
        }),
    };

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outcome = await service.process(claimed!, {
      workerId: 'w-stale',
      leaseVersion: claimed!.leaseVersion,
      logger,
      ensureOwnership: () => Promise.resolve(true),
    });

    expect(outcome).toEqual({ outcome: 'superseded' });
    expect(gh.postedReviews).toHaveLength(0);

    const saved = await db.prisma.review.findUniqueOrThrow({ where: { id: review.id } });
    expect(saved.status).toBe('SUPERSEDED');
  });

  it('prevents stale worker from posting or marking COMPLETED after lease ownership is lost', async () => {
    const { review } = await seedQueuedReview('ownersha123');
    const claimed = await claimReviewForProcessing(db.prisma, {
      reviewId: review.id,
      workerId: 'w-1',
      leaseMs: 30_000,
    });

    const gh = createMockGitHub({ pr: { headSha: 'ownersha123' } });
    let ownershipCalls = 0;

    const llm: LLMProvider = {
      reviewDiff: async () => {
        // Simulate another worker taking over leaseVersion in DB
        await db.prisma.review.update({
          where: { id: review.id },
          data: { lockedBy: 'w-2', leaseVersion: 2 },
        });
        return {
          model: 'gemini-3.5-flash-lite',
          providerRole: 'primary',
          inputTokens: 100,
          outputTokens: 20,
          output: { summary: 'Stale worker summary', findings: [] },
        };
      },
    };

    const service = new ReviewService({
      prisma: db.prisma,
      github: gh.provider,
      llm,
      maxDiffChars: 60_000,
      maxDiffTokens: 12_000,
      maxFilesPerPr: 30,
    });

    const outcome = await service.process(claimed!, {
      workerId: 'w-1',
      leaseVersion: claimed!.leaseVersion,
      logger,
      ensureOwnership: () => {
        ownershipCalls += 1;
        // First check passes before LLM call; second check before posting fails
        return Promise.resolve(ownershipCalls === 1);
      },
    });

    expect(outcome).toEqual({ outcome: 'superseded' });
    expect(gh.postedReviews).toHaveLength(0);

    const saved = await db.prisma.review.findUniqueOrThrow({ where: { id: review.id } });
    expect(saved.status).toBe('PROCESSING');
    expect(saved.lockedBy).toBe('w-2');
    expect(saved.leaseVersion).toBe(2);
  });
});
