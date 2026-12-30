import { randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import type { DbClient } from '../db/client.js';
import {
  computeCsrfToken,
  decryptToken,
  deriveSessionKeys,
  encryptToken,
  type SessionKeys,
  signValue,
  timingSafeEqualStrings,
  verifyCsrfToken,
  verifySignedValue,
} from '../db/crypto.js';
import type { ReviewStatus } from '../generated/prisma/enums.js';
import { GitHubAuthRevokedError } from '../providers/github.js';
import type { GitHubAuthProvider } from '../providers/interfaces.js';

export class UnauthorizedError extends Error {
  constructor(message = 'Authentication required') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  constructor(message = 'Forbidden') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends Error {
  constructor(message = 'Resource not found') {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  constructor(message = 'Conflict') {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface AuthUserDto {
  id: string;
  githubUserId: string;
  login: string;
  avatarUrl: string | null;
}

export interface AuthSessionContext {
  sessionId: string;
  user: AuthUserDto;
  csrfToken: string;
  csrfSecret: string;
  encryptedAccessToken: string;
  tokenExpiresAt: Date | null;
}

export interface RepositoryDto {
  id: string;
  githubRepoId: string;
  fullName: string;
  defaultBranch: string;
  reviewsEnabled: boolean;
  installationId: string;
  accountLogin: string;
  updatedAt: string;
}

export interface ReviewSummaryDto {
  id: string;
  repositoryId: string;
  repositoryFullName: string;
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headSha: string;
  status: ReviewStatus;
  model: string | null;
  promptVersion: string | null;
  attempts: number;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FindingDto {
  id: string;
  file: string;
  line: number | null;
  side: 'LEFT' | 'RIGHT';
  inDiff: boolean;
  severity: string;
  category: string;
  explanation: string;
  suggestion: string | null;
}

export interface ReviewDetailDto extends ReviewSummaryDto {
  summary: string | null;
  skippedFiles: unknown;
  githubReviewId: string | null;
  findings: FindingDto[];
}

const DEFAULT_REVALIDATE_INTERVAL_MS = 5 * 60_000;

export class AuthzService {
  private readonly prisma: DbClient;
  private readonly githubAuth: GitHubAuthProvider;
  private readonly clientId: string;
  private readonly appBaseUrl: string;
  private readonly appOrigin: string;
  private readonly sessionTtlHours: number;
  private readonly keys: SessionKeys;
  private readonly revalidateIntervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: DbClient;
    githubAuth: GitHubAuthProvider;
    clientId: string;
    appBaseUrl: string;
    sessionSecret: string;
    sessionTtlHours: number;
    logger: Logger;
    revalidateIntervalMs?: number;
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.githubAuth = deps.githubAuth;
    this.clientId = deps.clientId;
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
    this.appOrigin = new URL(this.appBaseUrl).origin;
    this.sessionTtlHours = deps.sessionTtlHours;
    this.keys = deriveSessionKeys(deps.sessionSecret);
    this.revalidateIntervalMs = deps.revalidateIntervalMs ?? DEFAULT_REVALIDATE_INTERVAL_MS;
    this.logger = deps.logger.child({ component: 'authz-service' });
    this.now = deps.now ?? (() => new Date());
  }

  createOAuthLoginRequest(): { authorizeUrl: string; signedStateCookie: string } {
    const state = randomBytes(24).toString('hex');
    const signedStateCookie = signValue(state, this.keys.signKey);
    const redirectUri = `${this.appBaseUrl}/auth/github/callback`;
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: redirectUri,
      state,
    });

    return {
      authorizeUrl: `https://github.com/login/oauth/authorize?${params.toString()}`,
      signedStateCookie,
    };
  }

  async completeOAuthCallback(params: {
    code: string;
    state: string;
    signedStateCookie: string | undefined;
  }): Promise<{
    signedSessionCookie: string;
    user: AuthUserDto;
    csrfToken: string;
    expiresAt: Date;
  }> {
    const expectedState = verifySignedValue(params.signedStateCookie, this.keys.signKey);
    if (!expectedState || !timingSafeEqualStrings(params.state, expectedState)) {
      throw new UnauthorizedError('Invalid OAuth state parameter');
    }

    const redirectUri = `${this.appBaseUrl}/auth/github/callback`;
    const token = await this.githubAuth.exchangeOAuthCode({
      code: params.code,
      redirectUri,
    });

    const ghUser = await this.githubAuth.getAuthenticatedUser(token.accessToken);
    const installations = await this.githubAuth.listUserInstallations(token.accessToken);

    const reposByInstallation = new Map<
      bigint,
      Array<{ id: bigint; fullName: string; defaultBranch: string }>
    >();
    for (const inst of installations) {
      const repos = await this.githubAuth.listUserInstallationRepositories(
        token.accessToken,
        inst.id,
      );
      reposByInstallation.set(inst.id, repos);
    }

    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.sessionTtlHours * 3_600_000);
    const encryptedAccessToken = encryptToken(token.accessToken, this.keys.encKey);
    const csrfSecret = randomBytes(32).toString('hex');

    const { userRecord, sessionRecord } = await this.prisma.$transaction(async (tx) => {
      const userRecord = await tx.user.upsert({
        where: { githubUserId: ghUser.id },
        create: {
          githubUserId: ghUser.id,
          login: ghUser.login,
          avatarUrl: ghUser.avatarUrl,
        },
        update: {
          login: ghUser.login,
          avatarUrl: ghUser.avatarUrl,
        },
      });

      const activeInstallationIds: string[] = [];
      for (const inst of installations) {
        const instRecord = await tx.installation.upsert({
          where: { githubInstallationId: inst.id },
          create: {
            githubInstallationId: inst.id,
            accountLogin: inst.accountLogin,
            accountType: inst.accountType,
          },
          update: {
            accountLogin: inst.accountLogin,
            accountType: inst.accountType,
          },
        });
        activeInstallationIds.push(instRecord.id);

        await tx.userInstallation.upsert({
          where: {
            userId_installationId: {
              userId: userRecord.id,
              installationId: instRecord.id,
            },
          },
          create: {
            userId: userRecord.id,
            installationId: instRecord.id,
            role: inst.role,
            syncedAt: now,
          },
          update: {
            role: inst.role,
            syncedAt: now,
          },
        });

        const repos = reposByInstallation.get(inst.id) ?? [];
        for (const repo of repos) {
          await tx.repository.upsert({
            where: { githubRepoId: repo.id },
            create: {
              installationId: instRecord.id,
              githubRepoId: repo.id,
              fullName: repo.fullName,
              defaultBranch: repo.defaultBranch,
              reviewsEnabled: false,
            },
            update: {
              installationId: instRecord.id,
              fullName: repo.fullName,
              defaultBranch: repo.defaultBranch,
              removedAt: null,
            },
          });
        }
      }

      await tx.userInstallation.deleteMany({
        where: {
          userId: userRecord.id,
          ...(activeInstallationIds.length > 0
            ? { installationId: { notIn: activeInstallationIds } }
            : {}),
        },
      });

      const sessionRecord = await tx.session.create({
        data: {
          userId: userRecord.id,
          encryptedAccessToken,
          tokenExpiresAt: token.tokenExpiresAt,
          csrfSecret,
          expiresAt,
        },
      });

      return { userRecord, sessionRecord };
    });

    const signedSessionCookie = signValue(sessionRecord.id, this.keys.signKey);
    const csrfToken = computeCsrfToken(sessionRecord.id, csrfSecret, this.keys.signKey);

    return {
      signedSessionCookie,
      user: {
        id: userRecord.id,
        githubUserId: userRecord.githubUserId.toString(),
        login: userRecord.login,
        avatarUrl: userRecord.avatarUrl,
      },
      csrfToken,
      expiresAt,
    };
  }

  async authenticateSession(signedSessionCookie: string | undefined): Promise<AuthSessionContext> {
    const sessionId = verifySignedValue(signedSessionCookie, this.keys.signKey);
    if (!sessionId) {
      throw new UnauthorizedError('Missing or invalid session cookie');
    }

    const session = await this.prisma.session.findUnique({
      where: { id: sessionId },
      include: { user: true },
    });

    if (!session) {
      throw new UnauthorizedError('Session not found');
    }

    const now = this.now();
    if (session.expiresAt <= now || (session.tokenExpiresAt && session.tokenExpiresAt <= now)) {
      await this.prisma.session.deleteMany({ where: { id: session.id } });
      throw new UnauthorizedError('Session expired');
    }

    return {
      sessionId: session.id,
      user: {
        id: session.user.id,
        githubUserId: session.user.githubUserId.toString(),
        login: session.user.login,
        avatarUrl: session.user.avatarUrl,
      },
      csrfToken: computeCsrfToken(session.id, session.csrfSecret, this.keys.signKey),
      csrfSecret: session.csrfSecret,
      encryptedAccessToken: session.encryptedAccessToken,
      tokenExpiresAt: session.tokenExpiresAt,
    };
  }

  assertCsrf(
    auth: AuthSessionContext,
    headers: {
      csrfTokenHeader: string | undefined;
      originHeader: string | undefined;
      refererHeader: string | undefined;
    },
  ): void {
    const originToCheck = headers.originHeader ?? headers.refererHeader;
    if (originToCheck) {
      let parsedOrigin: string;
      try {
        parsedOrigin = new URL(originToCheck).origin;
      } catch {
        throw new ForbiddenError('Invalid request origin');
      }
      if (parsedOrigin !== this.appOrigin) {
        throw new ForbiddenError('Cross-origin request rejected');
      }
    }

    if (
      !verifyCsrfToken(headers.csrfTokenHeader, auth.sessionId, auth.csrfSecret, this.keys.signKey)
    ) {
      throw new ForbiddenError('Invalid CSRF token');
    }
  }

  async logout(sessionId: string): Promise<void> {
    await this.prisma.session.deleteMany({ where: { id: sessionId } });
  }

  async revalidateUserAccess(
    auth: AuthSessionContext,
    options?: { force?: boolean },
  ): Promise<void> {
    const now = this.now();

    if (!options?.force) {
      const latest = await this.prisma.userInstallation.findFirst({
        where: { userId: auth.user.id },
        orderBy: { syncedAt: 'desc' },
        select: { syncedAt: true },
      });
      if (latest && now.getTime() - latest.syncedAt.getTime() < this.revalidateIntervalMs) {
        return;
      }
    }

    const accessToken = decryptToken(auth.encryptedAccessToken, this.keys.encKey);

    let installations;
    try {
      installations = await this.githubAuth.listUserInstallations(accessToken);
    } catch (err) {
      if (err instanceof GitHubAuthRevokedError) {
        await this.prisma.session.deleteMany({ where: { id: auth.sessionId } });
        throw new UnauthorizedError('GitHub access revoked; please sign in again');
      }
      throw err;
    }

    const reposByInstallation = new Map<
      bigint,
      Array<{ id: bigint; fullName: string; defaultBranch: string }>
    >();
    for (const inst of installations) {
      try {
        const repos = await this.githubAuth.listUserInstallationRepositories(accessToken, inst.id);
        reposByInstallation.set(inst.id, repos);
      } catch (err) {
        if (err instanceof GitHubAuthRevokedError) {
          await this.prisma.session.deleteMany({ where: { id: auth.sessionId } });
          throw new UnauthorizedError('GitHub access revoked; please sign in again');
        }
        this.logger.warn(
          { installationId: inst.id.toString(), err },
          'Failed refreshing installation repositories',
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const activeInstallationIds: string[] = [];

      for (const inst of installations) {
        const instRecord = await tx.installation.upsert({
          where: { githubInstallationId: inst.id },
          create: {
            githubInstallationId: inst.id,
            accountLogin: inst.accountLogin,
            accountType: inst.accountType,
          },
          update: {
            accountLogin: inst.accountLogin,
            accountType: inst.accountType,
          },
        });
        activeInstallationIds.push(instRecord.id);

        await tx.userInstallation.upsert({
          where: {
            userId_installationId: {
              userId: auth.user.id,
              installationId: instRecord.id,
            },
          },
          create: {
            userId: auth.user.id,
            installationId: instRecord.id,
            role: inst.role,
            syncedAt: now,
          },
          update: {
            role: inst.role,
            syncedAt: now,
          },
        });

        const repos = reposByInstallation.get(inst.id);
        if (repos) {
          for (const repo of repos) {
            await tx.repository.upsert({
              where: { githubRepoId: repo.id },
              create: {
                installationId: instRecord.id,
                githubRepoId: repo.id,
                fullName: repo.fullName,
                defaultBranch: repo.defaultBranch,
                reviewsEnabled: false,
              },
              update: {
                installationId: instRecord.id,
                fullName: repo.fullName,
                defaultBranch: repo.defaultBranch,
                removedAt: null,
              },
            });
          }
        }
      }

      await tx.userInstallation.deleteMany({
        where: {
          userId: auth.user.id,
          ...(activeInstallationIds.length > 0
            ? { installationId: { notIn: activeInstallationIds } }
            : {}),
        },
      });
    });
  }

  async listRepositories(auth: AuthSessionContext): Promise<RepositoryDto[]> {
    await this.revalidateUserAccess(auth);

    const rows = await this.prisma.repository.findMany({
      where: {
        removedAt: null,
        installation: {
          deletedAt: null,
          users: {
            some: { userId: auth.user.id },
          },
        },
      },
      include: {
        installation: {
          select: { accountLogin: true },
        },
      },
      orderBy: { fullName: 'asc' },
    });

    return rows.map((r) => ({
      id: r.id,
      githubRepoId: r.githubRepoId.toString(),
      fullName: r.fullName,
      defaultBranch: r.defaultBranch,
      reviewsEnabled: r.reviewsEnabled,
      installationId: r.installationId,
      accountLogin: r.installation.accountLogin,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async setRepositoryReviewsEnabled(
    auth: AuthSessionContext,
    repositoryId: string,
    reviewsEnabled: boolean,
  ): Promise<RepositoryDto> {
    await this.revalidateUserAccess(auth, { force: true });

    const repo = await this.prisma.repository.findUnique({
      where: { id: repositoryId },
      include: {
        installation: {
          select: {
            deletedAt: true,
            accountLogin: true,
            users: {
              where: { userId: auth.user.id },
              select: { userId: true },
            },
          },
        },
      },
    });

    if (!repo || repo.removedAt !== null || repo.installation.deletedAt !== null) {
      throw new NotFoundError('Repository not found');
    }

    if (repo.installation.users.length === 0) {
      throw new ForbiddenError('You do not have access to this repository installation');
    }

    const updated = await this.prisma.repository.update({
      where: { id: repo.id },
      data: { reviewsEnabled },
    });

    return {
      id: updated.id,
      githubRepoId: updated.githubRepoId.toString(),
      fullName: updated.fullName,
      defaultBranch: updated.defaultBranch,
      reviewsEnabled: updated.reviewsEnabled,
      installationId: updated.installationId,
      accountLogin: repo.installation.accountLogin,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async listReviews(
    auth: AuthSessionContext,
    filters: { status?: ReviewStatus | undefined; repositoryId?: string | undefined },
  ): Promise<ReviewSummaryDto[]> {
    await this.revalidateUserAccess(auth);

    const rows = await this.prisma.review.findMany({
      where: {
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.repositoryId ? { repositoryId: filters.repositoryId } : {}),
        repository: {
          installation: {
            deletedAt: null,
            users: {
              some: { userId: auth.user.id },
            },
          },
        },
      },
      include: {
        repository: {
          select: { fullName: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return rows.map((r) => ({
      id: r.id,
      repositoryId: r.repositoryId,
      repositoryFullName: r.repository.fullName,
      prNumber: r.prNumber,
      prTitle: r.prTitle,
      prUrl: r.prUrl,
      headSha: r.headSha,
      status: r.status,
      model: r.model,
      promptVersion: r.promptVersion,
      attempts: r.attempts,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      latencyMs: r.latencyMs,
      error: r.error,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async getReviewDetail(auth: AuthSessionContext, reviewId: string): Promise<ReviewDetailDto> {
    await this.revalidateUserAccess(auth);

    const row = await this.prisma.review.findUnique({
      where: { id: reviewId },
      include: {
        repository: {
          select: {
            fullName: true,
            installation: {
              select: {
                deletedAt: true,
                users: {
                  where: { userId: auth.user.id },
                  select: { userId: true },
                },
              },
            },
          },
        },
        findings: {
          orderBy: [{ severity: 'asc' }, { file: 'asc' }, { line: 'asc' }],
        },
      },
    });

    if (!row || row.repository.installation.deletedAt !== null) {
      throw new NotFoundError('Review not found');
    }

    if (row.repository.installation.users.length === 0) {
      throw new ForbiddenError('You do not have access to this review');
    }

    return {
      id: row.id,
      repositoryId: row.repositoryId,
      repositoryFullName: row.repository.fullName,
      prNumber: row.prNumber,
      prTitle: row.prTitle,
      prUrl: row.prUrl,
      headSha: row.headSha,
      status: row.status,
      model: row.model,
      promptVersion: row.promptVersion,
      attempts: row.attempts,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      latencyMs: row.latencyMs,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      summary: row.summary,
      skippedFiles: row.skippedFiles,
      githubReviewId: row.githubReviewId !== null ? row.githubReviewId.toString() : null,
      findings: row.findings.map((f) => ({
        id: f.id,
        file: f.file,
        line: f.line,
        side: f.side,
        inDiff: f.inDiff,
        severity: f.severity,
        category: f.category,
        explanation: f.explanation,
        suggestion: f.suggestion,
      })),
    };
  }

  async retryFailedReview(auth: AuthSessionContext, reviewId: string): Promise<ReviewSummaryDto> {
    await this.revalidateUserAccess(auth, { force: true });

    const now = this.now();

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.review.findUnique({
        where: { id: reviewId },
        include: {
          repository: {
            select: {
              fullName: true,
              removedAt: true,
              installation: {
                select: {
                  deletedAt: true,
                  users: {
                    where: { userId: auth.user.id },
                    select: { userId: true },
                  },
                },
              },
            },
          },
        },
      });

      if (
        !existing ||
        existing.repository.removedAt !== null ||
        existing.repository.installation.deletedAt !== null
      ) {
        throw new NotFoundError('Review not found');
      }

      if (existing.repository.installation.users.length === 0) {
        throw new ForbiddenError('You do not have access to this review');
      }

      if (existing.status !== 'FAILED') {
        throw new ConflictError(
          `Only FAILED reviews can be retried (current status: ${existing.status})`,
        );
      }

      const affected = await tx.$executeRaw`
        UPDATE reviews
        SET status = 'QUEUED'::"ReviewStatus",
            attempts = 0,
            error = NULL,
            next_attempt_at = NULL,
            locked_by = NULL,
            lease_expires_at = NULL,
            heartbeat_at = NULL,
            updated_at = NOW()
        WHERE id = ${reviewId}
          AND status = 'FAILED'::"ReviewStatus"
      `;

      if (affected === 0) {
        throw new ConflictError('Review status changed concurrently; retry rejected');
      }

      await tx.outboxEvent.create({
        data: {
          eventType: 'REVIEW_REQUESTED',
          aggregateType: 'REVIEW',
          aggregateId: reviewId,
          payload: { reviewId },
          status: 'PENDING',
          nextAttemptAt: now,
        },
      });

      const updated = await tx.review.findUniqueOrThrow({
        where: { id: reviewId },
      });

      return {
        id: updated.id,
        repositoryId: updated.repositoryId,
        repositoryFullName: existing.repository.fullName,
        prNumber: updated.prNumber,
        prTitle: updated.prTitle,
        prUrl: updated.prUrl,
        headSha: updated.headSha,
        status: updated.status,
        model: updated.model,
        promptVersion: updated.promptVersion,
        attempts: updated.attempts,
        inputTokens: updated.inputTokens,
        outputTokens: updated.outputTokens,
        latencyMs: updated.latencyMs,
        error: updated.error,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }
}
