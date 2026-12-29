import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import pino from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createDatabase, type DatabaseHandle } from '../../src/db/client.js';
import { OAUTH_STATE_COOKIE_NAME, SESSION_COOKIE_NAME } from '../../src/http/routes/auth.js';
import { buildServer } from '../../src/http/server.js';
import { GitHubAuthRevokedError } from '../../src/providers/github.js';
import type {
  GitHubAuthProvider,
  GitHubUserInstallation,
  GitHubUserRepository,
} from '../../src/providers/interfaces.js';
import { AuthzService } from '../../src/services/authz.js';

const logger = pino({ level: 'silent' });
const SESSION_SECRET = 'phase5-session-secret-at-least-32-chars!!';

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

function getDatabaseUrl(): string {
  const cfg = loadConfig({
    NODE_ENV: 'test',
    PORT: '3000',
    APP_BASE_URL: 'http://localhost:3000',
    RUN_MODE: 'api',
    LOG_LEVEL: 'silent',
    DATABASE_URL:
      process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/ai_pr_reviewer',
    RABBITMQ_URL: process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672',
    GITHUB_APP_ID: '123',
    GITHUB_PRIVATE_KEY: 'key',
    GITHUB_WEBHOOK_SECRET: 'secret-123456789012345',
    GITHUB_CLIENT_ID: 'gh-client-id',
    GITHUB_CLIENT_SECRET: 'gh-client-secret',
    SESSION_SECRET,
    LLM_PRIMARY_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    LLM_PRIMARY_API_KEY: 'k1',
    LLM_PRIMARY_MODEL: 'gemini-3.5-flash-lite',
    LLM_FALLBACK_BASE_URL: 'https://api.groq.com/openai/v1',
    LLM_FALLBACK_API_KEY: 'k2',
    LLM_FALLBACK_MODEL: 'openai/gpt-oss-20b',
  });
  return cfg.DATABASE_URL;
}

describe('Phase 5 integration: GitHub OAuth, server-side authz, CSRF, and dashboard API', () => {
  let db: DatabaseHandle;
  let tempWebDir: string;

  beforeAll(async () => {
    const testDbUrl = await prepareTestDatabaseUrl(getDatabaseUrl());
    db = createDatabase({ databaseUrl: testDbUrl, logger });
    tempWebDir = mkdtempSync(path.join(tmpdir(), 'ai-pr-web-'));
    writeFileSync(path.join(tempWebDir, 'index.html'), '<html><body>Dashboard</body></html>');
  }, 20_000);

  afterAll(async () => {
    await db.close();
    rmSync(tempWebDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.prisma.finding.deleteMany();
    await db.prisma.outboxEvent.deleteMany();
    await db.prisma.review.deleteMany();
    await db.prisma.session.deleteMany();
    await db.prisma.userInstallation.deleteMany();
    await db.prisma.repository.deleteMany();
    await db.prisma.installation.deleteMany();
    await db.prisma.user.deleteMany();
  });

  function createMockGitHubAuth() {
    const usersByCode = new Map<
      string,
      {
        token: string;
        user: { id: bigint; login: string; avatarUrl: string | null };
        installations: GitHubUserInstallation[];
        reposByInst: Map<string, GitHubUserRepository[]>;
      }
    >();

    const revokedTokens = new Set<string>();

    const provider: GitHubAuthProvider = {
      exchangeOAuthCode: ({ code }) => {
        const entry = usersByCode.get(code);
        if (!entry) {
          return Promise.reject(new Error(`Unknown code ${code}`));
        }
        return Promise.resolve({ accessToken: entry.token, tokenExpiresAt: null });
      },
      getAuthenticatedUser: (token) => {
        if (revokedTokens.has(token)) {
          return Promise.reject(new GitHubAuthRevokedError('revoked'));
        }
        const entry = Array.from(usersByCode.values()).find((u) => u.token === token);
        if (!entry) {
          return Promise.reject(new GitHubAuthRevokedError('unknown token'));
        }
        return Promise.resolve(entry.user);
      },
      listUserInstallations: (token) => {
        if (revokedTokens.has(token)) {
          return Promise.reject(new GitHubAuthRevokedError('revoked'));
        }
        const entry = Array.from(usersByCode.values()).find((u) => u.token === token);
        return Promise.resolve(entry ? entry.installations : []);
      },
      listUserInstallationRepositories: (token, instId) => {
        if (revokedTokens.has(token)) {
          return Promise.reject(new GitHubAuthRevokedError('revoked'));
        }
        const entry = Array.from(usersByCode.values()).find((u) => u.token === token);
        return Promise.resolve(entry?.reposByInst.get(instId.toString()) ?? []);
      },
    };

    return { provider, usersByCode, revokedTokens };
  }

  async function loginViaOAuth(
    app: Awaited<ReturnType<typeof buildServer>>,
    code: string,
  ): Promise<{ sessionCookie: string; csrfToken: string }> {
    const startRes = await app.inject({ method: 'GET', url: '/auth/github' });
    expect(startRes.statusCode).toBe(302);
    const location = startRes.headers.location!;
    const state = new URL(location).searchParams.get('state')!;
    const stateCookie = startRes.cookies.find((c) => c.name === OAUTH_STATE_COOKIE_NAME)!;

    const cbRes = await app.inject({
      method: 'GET',
      url: `/auth/github/callback?code=${code}&state=${state}`,
      headers: {
        accept: 'application/json',
        cookie: `${OAUTH_STATE_COOKIE_NAME}=${stateCookie.value}`,
      },
    });
    expect(cbRes.statusCode).toBe(200);
    const sessionCookieObj = cbRes.cookies.find((c) => c.name === SESSION_COOKIE_NAME)!;
    expect(sessionCookieObj.httpOnly).toBe(true);
    expect(sessionCookieObj.sameSite).toBe('Lax');

    const body = cbRes.json<{ user: { login: string }; csrfToken: string }>();
    return { sessionCookie: sessionCookieObj.value, csrfToken: body.csrfToken };
  }

  it('validates OAuth state, stores tokens server-side only, enforces session expiry and SPA fallback', async () => {
    const mockAuth = createMockGitHubAuth();
    mockAuth.usersByCode.set('code-alice', {
      token: 'ghu_alice_super_secret_token',
      user: {
        id: BigInt(101),
        login: 'alice',
        avatarUrl: 'https://avatars.githubusercontent.com/u/101',
      },
      installations: [
        { id: BigInt(501), accountLogin: 'alice-org', accountType: 'Organization', role: 'admin' },
      ],
      reposByInst: new Map([
        ['501', [{ id: BigInt(9001), fullName: 'alice-org/app', defaultBranch: 'main' }]],
      ]),
    });

    let currentNow = new Date('2026-12-25T10:00:00Z');
    const authzService = new AuthzService({
      prisma: db.prisma,
      githubAuth: mockAuth.provider,
      clientId: 'gh-client-id',
      appBaseUrl: 'http://localhost:3000',
      sessionSecret: SESSION_SECRET,
      sessionTtlHours: 1,
      logger,
      now: () => currentNow,
    });

    const app = await buildServer({
      config: {
        NODE_ENV: 'test',
        PORT: 3000,
        RUN_MODE: 'api',
        APP_BASE_URL: 'http://localhost:3000',
      },
      logger,
      healthProbes: [],
      authzService,
      webDistDir: tempWebDir,
    });

    // Rejects tampered/missing OAuth state
    const badState = await app.inject({
      method: 'GET',
      url: '/auth/github/callback?code=code-alice&state=wrong-state',
    });
    expect(badState.statusCode).toBe(401);

    const { sessionCookie } = await loginViaOAuth(app, 'code-alice');
    expect(sessionCookie).not.toContain('ghu_alice_super_secret_token');

    // Session works before expiry
    const meRes = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json<{ user: { login: string } }>().user.login).toBe('alice');

    // SPA serves index.html for UI paths, 404 JSON for unknown /api paths
    const spaRes = await app.inject({ method: 'GET', url: '/repositories' });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.body).toContain('Dashboard');
    const api404 = await app.inject({ method: 'GET', url: '/api/nonexistent' });
    expect(api404.statusCode).toBe(404);

    // Session expiry invalidates access
    currentNow = new Date('2026-12-25T12:00:00Z');
    const expiredRes = await app.inject({
      method: 'GET',
      url: '/api/repositories',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${sessionCookie}` },
    });
    expect(expiredRes.statusCode).toBe(401);

    await app.close();
  });

  it('enforces installation-scoped authorization, CSRF protection, review filtering, retry, and permission revalidation', async () => {
    const mockAuth = createMockGitHubAuth();
    mockAuth.usersByCode.set('code-alice', {
      token: 'ghu_alice_token',
      user: { id: BigInt(101), login: 'alice', avatarUrl: null },
      installations: [
        { id: BigInt(501), accountLogin: 'alice-org', accountType: 'Organization', role: 'admin' },
      ],
      reposByInst: new Map([
        ['501', [{ id: BigInt(9001), fullName: 'alice-org/app', defaultBranch: 'main' }]],
      ]),
    });
    mockAuth.usersByCode.set('code-bob', {
      token: 'ghu_bob_token',
      user: { id: BigInt(202), login: 'bob', avatarUrl: null },
      installations: [
        { id: BigInt(502), accountLogin: 'bob-org', accountType: 'Organization', role: 'admin' },
      ],
      reposByInst: new Map([
        ['502', [{ id: BigInt(9002), fullName: 'bob-org/secret', defaultBranch: 'main' }]],
      ]),
    });

    const authzService = new AuthzService({
      prisma: db.prisma,
      githubAuth: mockAuth.provider,
      clientId: 'gh-client-id',
      appBaseUrl: 'http://localhost:3000',
      sessionSecret: SESSION_SECRET,
      sessionTtlHours: 24,
      logger,
      revalidateIntervalMs: 60_000,
    });

    const app = await buildServer({
      config: {
        NODE_ENV: 'test',
        PORT: 3000,
        RUN_MODE: 'api',
        APP_BASE_URL: 'http://localhost:3000',
      },
      logger,
      healthProbes: [],
      authzService,
    });

    const alice = await loginViaOAuth(app, 'code-alice');
    const bob = await loginViaOAuth(app, 'code-bob');

    const aliceReposRes = await app.inject({
      method: 'GET',
      url: '/api/repositories',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}` },
    });
    expect(aliceReposRes.statusCode).toBe(200);
    const aliceRepos = aliceReposRes.json<{
      repositories: Array<{ id: string; fullName: string }>;
    }>().repositories;
    expect(aliceRepos.map((r) => r.fullName)).toEqual(['alice-org/app']);

    const bobReposRes = await app.inject({
      method: 'GET',
      url: '/api/repositories',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${bob.sessionCookie}` },
    });
    const bobRepo = bobReposRes.json<{ repositories: Array<{ id: string; fullName: string }> }>()
      .repositories[0]!;
    expect(bobRepo.fullName).toBe('bob-org/secret');

    // Seed a FAILED review in Bob's repo and a COMPLETED review in Alice's repo
    const bobFailedReview = await db.prisma.review.create({
      data: {
        repositoryId: bobRepo.id,
        prNumber: 9,
        prTitle: 'Secret PR',
        prUrl: 'https://github.com/bob-org/secret/pull/9',
        headSha: 'bobsha123',
        status: 'FAILED',
        attempts: 3,
        error: 'LLM outage',
      },
    });
    const aliceReview = await db.prisma.review.create({
      data: {
        repositoryId: aliceRepos[0]!.id,
        prNumber: 4,
        prTitle: 'Alice PR',
        prUrl: 'https://github.com/alice-org/app/pull/4',
        headSha: 'alicesha123',
        status: 'COMPLETED',
        summary: 'Looks good',
      },
    });

    // Alice cannot see Bob's review in list, detail, repo toggle, or retry
    const aliceListRes = await app.inject({
      method: 'GET',
      url: '/api/reviews',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}` },
    });
    expect(
      aliceListRes.json<{ reviews: Array<{ id: string }> }>().reviews.map((r) => r.id),
    ).toEqual([aliceReview.id]);

    const crossDetail = await app.inject({
      method: 'GET',
      url: `/api/reviews/${bobFailedReview.id}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}` },
    });
    expect(crossDetail.statusCode).toBe(403);

    const crossToggle = await app.inject({
      method: 'PATCH',
      url: `/api/repositories/${bobRepo.id}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}`,
        'x-csrf-token': alice.csrfToken,
      },
      payload: { reviewsEnabled: true },
    });
    expect(crossToggle.statusCode).toBe(403);

    const crossRetry = await app.inject({
      method: 'POST',
      url: `/api/reviews/${bobFailedReview.id}/retry`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}`,
        'x-csrf-token': alice.csrfToken,
      },
    });
    expect(crossRetry.statusCode).toBe(403);

    // CSRF protection rejects missing/invalid X-CSRF-Token or cross-origin header
    const missingCsrf = await app.inject({
      method: 'PATCH',
      url: `/api/repositories/${aliceRepos[0]!.id}`,
      headers: { cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}` },
      payload: { reviewsEnabled: true },
    });
    expect(missingCsrf.statusCode).toBe(403);

    const validToggle = await app.inject({
      method: 'PATCH',
      url: `/api/repositories/${aliceRepos[0]!.id}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}`,
        'x-csrf-token': alice.csrfToken,
      },
      payload: { reviewsEnabled: true },
    });
    expect(validToggle.statusCode).toBe(200);
    expect(
      validToggle.json<{ repository: { reviewsEnabled: boolean } }>().repository.reviewsEnabled,
    ).toBe(true);

    // Bob retries his own FAILED review -> queued + new OutboxEvent created
    const bobRetry = await app.inject({
      method: 'POST',
      url: `/api/reviews/${bobFailedReview.id}/retry`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${bob.sessionCookie}`,
        'x-csrf-token': bob.csrfToken,
      },
    });
    expect(bobRetry.statusCode).toBe(200);
    expect(bobRetry.json<{ review: { status: string; attempts: number } }>().review).toMatchObject({
      status: 'QUEUED',
      attempts: 0,
    });
    const outboxAfterRetry = await db.prisma.outboxEvent.findFirst({
      where: { aggregateId: bobFailedReview.id, status: 'PENDING' },
    });
    expect(outboxAfterRetry).not.toBeNull();

    // Permission revalidation: revoke Bob's installation membership on GitHub -> Bob loses access
    mockAuth.usersByCode.get('code-bob')!.installations = [];
    const revokedToggle = await app.inject({
      method: 'PATCH',
      url: `/api/repositories/${bobRepo.id}`,
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${bob.sessionCookie}`,
        'x-csrf-token': bob.csrfToken,
      },
      payload: { reviewsEnabled: false },
    });
    expect(revokedToggle.statusCode).toBe(403);

    // Status filter works
    const completedFilter = await app.inject({
      method: 'GET',
      url: '/api/reviews?status=COMPLETED',
      headers: { cookie: `${SESSION_COOKIE_NAME}=${alice.sessionCookie}` },
    });
    expect(completedFilter.statusCode).toBe(200);
    expect(completedFilter.json<{ reviews: unknown[] }>().reviews).toHaveLength(1);

    await app.close();
  });
});
