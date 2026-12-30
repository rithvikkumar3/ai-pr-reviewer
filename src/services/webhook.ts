import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import type { DbClient } from '../db/client.js';
import { Prisma } from '../generated/prisma/client.js';
import {
  hashWebhookPayload,
  installationRepositoriesWebhookSchema,
  installationWebhookSchema,
  pullRequestWebhookSchema,
  verifyGitHubSignature,
} from '../providers/githubWebhook.js';

export class WebhookAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookAuthError';
  }
}

export class WebhookValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookValidationError';
  }
}

export type WebhookOutcome =
  | { outcome: 'duplicate' }
  | { outcome: 'ignored'; reason: string }
  | { outcome: 'already_exists'; reviewId: string }
  | { outcome: 'skipped'; reason: string; reviewId: string }
  | { outcome: 'queued'; reviewId: string };

export interface WebhookInput {
  deliveryId: string | undefined;
  event: string | undefined;
  signature: string | undefined;
  rawBody: Buffer;
}

export function formatUtcDateKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

export class WebhookService {
  private readonly prisma: DbClient;
  private readonly webhookSecret: string;
  private readonly maxReviewsPerDay: number;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: {
    prisma: DbClient;
    webhookSecret: string;
    maxReviewsPerDay: number;
    logger: Logger;
    now?: () => Date;
  }) {
    this.prisma = deps.prisma;
    this.webhookSecret = deps.webhookSecret;
    this.maxReviewsPerDay = deps.maxReviewsPerDay;
    this.logger = deps.logger.child({ component: 'webhook-service' });
    this.now = deps.now ?? (() => new Date());
  }

  async handleWebhook(input: WebhookInput): Promise<WebhookOutcome> {
    if (!verifyGitHubSignature(input.rawBody, input.signature, this.webhookSecret)) {
      throw new WebhookAuthError('Invalid GitHub webhook signature');
    }

    if (!input.deliveryId) {
      throw new WebhookValidationError('Missing X-GitHub-Delivery header');
    }
    if (!input.event) {
      throw new WebhookValidationError('Missing X-GitHub-Event header');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      throw new WebhookValidationError('Invalid JSON payload');
    }

    if (typeof payload !== 'object' || payload === null) {
      throw new WebhookValidationError('Webhook payload must be a JSON object');
    }

    const actionRaw = (payload as Record<string, unknown>).action;
    const action = typeof actionRaw === 'string' ? actionRaw : null;
    const payloadHash = hashWebhookPayload(input.rawBody);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.webhookDelivery.create({
          data: {
            deliveryId: input.deliveryId!,
            event: input.event!,
            action,
            payloadHash,
          },
        });

        if (input.event === 'ping') {
          return { outcome: 'ignored', reason: 'ping' };
        }

        if (input.event === 'installation') {
          return this.handleInstallationEvent(tx, payload);
        }

        if (input.event === 'installation_repositories') {
          return this.handleInstallationReposEvent(tx, payload);
        }

        if (input.event === 'pull_request') {
          return this.handlePullRequestEvent(tx, payload);
        }

        return { outcome: 'ignored', reason: `unsupported_event:${input.event}` };
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        this.logger.info(
          { deliveryId: input.deliveryId, event: input.event },
          'Duplicate webhook delivery ignored',
        );
        return { outcome: 'duplicate' };
      }
      throw err;
    }
  }

  private async handleInstallationEvent(
    tx: Prisma.TransactionClient,
    rawPayload: unknown,
  ): Promise<WebhookOutcome> {
    const parsed = installationWebhookSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new WebhookValidationError('Invalid installation webhook payload');
    }

    const { action, installation, repositories } = parsed.data;
    const githubInstallationId = BigInt(installation.id);

    if (action === 'created') {
      const record = await tx.installation.upsert({
        where: { githubInstallationId },
        create: {
          githubInstallationId,
          accountLogin: installation.account.login,
          accountType: installation.account.type,
        },
        update: {
          accountLogin: installation.account.login,
          accountType: installation.account.type,
          deletedAt: null,
          suspendedAt: null,
        },
      });

      for (const repo of repositories) {
        await tx.repository.upsert({
          where: { githubRepoId: BigInt(repo.id) },
          create: {
            installationId: record.id,
            githubRepoId: BigInt(repo.id),
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            reviewsEnabled: false,
          },
          update: {
            installationId: record.id,
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            removedAt: null,
          },
        });
      }

      return { outcome: 'ignored', reason: 'installation_created' };
    }

    if (action === 'suspend') {
      await tx.installation.updateMany({
        where: { githubInstallationId },
        data: { suspendedAt: this.now() },
      });
      return { outcome: 'ignored', reason: 'installation_suspended' };
    }

    if (action === 'unsuspend') {
      await tx.installation.updateMany({
        where: { githubInstallationId },
        data: { suspendedAt: null },
      });
      return { outcome: 'ignored', reason: 'installation_unsuspended' };
    }

    if (action === 'deleted') {
      const existing = await tx.installation.findUnique({
        where: { githubInstallationId },
        select: { id: true },
      });

      if (existing) {
        const now = this.now();
        await tx.installation.update({
          where: { id: existing.id },
          data: { deletedAt: now },
        });
        await tx.repository.updateMany({
          where: { installationId: existing.id },
          data: { removedAt: now, reviewsEnabled: false },
        });
        await tx.userInstallation.deleteMany({
          where: { installationId: existing.id },
        });
        await tx.$executeRaw`
          UPDATE reviews r
          SET status = 'SUPERSEDED'::"ReviewStatus",
              locked_by = NULL,
              lease_expires_at = NULL,
              heartbeat_at = NULL,
              updated_at = NOW()
          FROM repositories repo
          WHERE r.repository_id = repo.id
            AND repo.installation_id = ${existing.id}
            AND r.status IN ('QUEUED'::"ReviewStatus", 'PROCESSING'::"ReviewStatus", 'RETRY_WAIT'::"ReviewStatus")
        `;
      }

      return { outcome: 'ignored', reason: 'installation_deleted' };
    }

    return { outcome: 'ignored', reason: `installation_${action}` };
  }

  private async handleInstallationReposEvent(
    tx: Prisma.TransactionClient,
    rawPayload: unknown,
  ): Promise<WebhookOutcome> {
    const parsed = installationRepositoriesWebhookSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new WebhookValidationError('Invalid installation_repositories webhook payload');
    }

    const { action, installation, repositories_added, repositories_removed } = parsed.data;
    const githubInstallationId = BigInt(installation.id);

    let inst = await tx.installation.findUnique({
      where: { githubInstallationId },
      select: { id: true },
    });

    if (!inst && action === 'added' && installation.account) {
      inst = await tx.installation.create({
        data: {
          githubInstallationId,
          accountLogin: installation.account.login,
          accountType: installation.account.type,
        },
        select: { id: true },
      });
    }

    if (action === 'added' && inst) {
      for (const repo of repositories_added) {
        await tx.repository.upsert({
          where: { githubRepoId: BigInt(repo.id) },
          create: {
            installationId: inst.id,
            githubRepoId: BigInt(repo.id),
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            reviewsEnabled: false,
          },
          update: {
            installationId: inst.id,
            fullName: repo.full_name,
            defaultBranch: repo.default_branch,
            removedAt: null,
          },
        });
      }
      return { outcome: 'ignored', reason: 'repositories_added' };
    }

    if (action === 'removed') {
      const removedIds = repositories_removed.map((r) => BigInt(r.id));
      if (removedIds.length > 0) {
        await tx.repository.updateMany({
          where: { githubRepoId: { in: removedIds } },
          data: { removedAt: this.now(), reviewsEnabled: false },
        });
      }
      return { outcome: 'ignored', reason: 'repositories_removed' };
    }

    return { outcome: 'ignored', reason: `installation_repositories_${action}` };
  }

  private async handlePullRequestEvent(
    tx: Prisma.TransactionClient,
    rawPayload: unknown,
  ): Promise<WebhookOutcome> {
    const parsed = pullRequestWebhookSchema.safeParse(rawPayload);
    if (!parsed.success) {
      throw new WebhookValidationError('Invalid pull_request webhook payload');
    }

    const { action, number: prNumber, installation, repository, pull_request: pr } = parsed.data;
    if (action !== 'opened' && action !== 'reopened' && action !== 'synchronize') {
      return { outcome: 'ignored', reason: `pull_request_${action}` };
    }

    const repoRecord = await tx.repository.findUnique({
      where: { githubRepoId: BigInt(repository.id) },
      include: {
        installation: {
          select: {
            githubInstallationId: true,
            suspendedAt: true,
            deletedAt: true,
          },
        },
      },
    });

    if (
      !repoRecord ||
      repoRecord.installation.githubInstallationId !== BigInt(installation.id) ||
      repoRecord.installation.deletedAt !== null ||
      repoRecord.installation.suspendedAt !== null ||
      repoRecord.removedAt !== null ||
      !repoRecord.reviewsEnabled
    ) {
      return { outcome: 'ignored', reason: 'repository_inactive_or_disabled' };
    }

    const headSha = pr.head.sha;

    // Supersede any active/queued reviews on older commits of this PR.
    await tx.$executeRaw`
      UPDATE reviews
      SET status = 'SUPERSEDED'::"ReviewStatus",
          locked_by = NULL,
          lease_expires_at = NULL,
          heartbeat_at = NULL,
          updated_at = NOW()
      WHERE repository_id = ${repoRecord.id}
        AND pr_number = ${prNumber}
        AND head_sha <> ${headSha}
        AND status IN ('QUEUED'::"ReviewStatus", 'PROCESSING'::"ReviewStatus", 'RETRY_WAIT'::"ReviewStatus")
    `;

    const newReviewId = randomUUID();
    const inserted = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO reviews (
        id, repository_id, pr_number, pr_title, pr_url, head_sha, status, created_at, updated_at
      )
      VALUES (
        ${newReviewId}, ${repoRecord.id}, ${prNumber}, ${pr.title}, ${pr.html_url},
        ${headSha}, 'QUEUED'::"ReviewStatus", NOW(), NOW()
      )
      ON CONFLICT (repository_id, pr_number, head_sha) DO NOTHING
      RETURNING id
    `;

    if (inserted.length === 0) {
      const existing = await tx.review.findUniqueOrThrow({
        where: {
          repositoryId_prNumber_headSha: {
            repositoryId: repoRecord.id,
            prNumber,
            headSha,
          },
        },
        select: { id: true },
      });

      this.logger.info(
        { reviewId: existing.id, repo: repoRecord.fullName, prNumber, headSha },
        'Review already exists for PR head SHA; skipping quota and enqueue',
      );
      return { outcome: 'already_exists', reviewId: existing.id };
    }

    const dateKey = formatUtcDateKey(this.now());
    const quotaRows = await tx.$queryRaw<Array<{ count: number }>>`
      INSERT INTO daily_quotas (date_key, count, updated_at)
      VALUES (${dateKey}, 1, NOW())
      ON CONFLICT (date_key) DO UPDATE
        SET count = daily_quotas.count + 1,
            updated_at = NOW()
        WHERE daily_quotas.count < ${this.maxReviewsPerDay}
      RETURNING count
    `;

    if (quotaRows.length === 0) {
      await tx.review.update({
        where: { id: newReviewId },
        data: {
          status: 'SKIPPED',
          error: 'Daily review quota exceeded',
        },
      });
      this.logger.warn(
        { reviewId: newReviewId, dateKey, maxReviewsPerDay: this.maxReviewsPerDay },
        'Daily review quota exceeded; review marked SKIPPED',
      );
      return { outcome: 'skipped', reason: 'daily_quota_exceeded', reviewId: newReviewId };
    }

    await tx.outboxEvent.create({
      data: {
        eventType: 'REVIEW_REQUESTED',
        aggregateType: 'REVIEW',
        aggregateId: newReviewId,
        payload: { reviewId: newReviewId },
        status: 'PENDING',
        nextAttemptAt: this.now(),
      },
    });

    this.logger.info(
      { reviewId: newReviewId, repo: repoRecord.fullName, prNumber, headSha },
      'Review queued via transactional outbox',
    );
    return { outcome: 'queued', reviewId: newReviewId };
  }
}
