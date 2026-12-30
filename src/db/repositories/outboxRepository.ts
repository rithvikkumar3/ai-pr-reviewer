import type { DbClient } from '../client.js';
import type { Prisma } from '../../generated/prisma/client.js';

export interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Prisma.JsonValue;
  attempts: number;
  claimVersion: number;
  lockedBy: string;
}

export async function claimPendingOutboxEvents(
  prisma: DbClient,
  params: { publisherId: string; leaseMs: number; limit: number },
): Promise<ClaimedOutboxEvent[]> {
  return prisma.$transaction(async (tx) => {
    return tx.$queryRaw<ClaimedOutboxEvent[]>`
      UPDATE outbox_events
      SET locked_by = ${params.publisherId},
          claim_version = claim_version + 1,
          lease_expires_at = NOW() + (${params.leaseMs} * INTERVAL '1 millisecond'),
          attempts = attempts + 1,
          updated_at = NOW()
      WHERE id IN (
        SELECT id
        FROM outbox_events
        WHERE status = 'PENDING'::"OutboxStatus"
          AND next_attempt_at <= NOW()
          AND (lease_expires_at IS NULL OR lease_expires_at < NOW())
        ORDER BY next_attempt_at ASC
        LIMIT ${params.limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING
        id,
        event_type AS "eventType",
        aggregate_type AS "aggregateType",
        aggregate_id AS "aggregateId",
        payload,
        attempts,
        claim_version AS "claimVersion",
        locked_by AS "lockedBy"
    `;
  });
}

export async function markOutboxPublished(
  prisma: DbClient,
  params: { id: string; lockedBy: string; claimVersion: number },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE outbox_events
    SET status = 'PUBLISHED'::"OutboxStatus",
        published_at = NOW(),
        locked_by = NULL,
        lease_expires_at = NULL,
        last_error = NULL,
        updated_at = NOW()
    WHERE id = ${params.id}
      AND status = 'PENDING'::"OutboxStatus"
      AND locked_by = ${params.lockedBy}
      AND claim_version = ${params.claimVersion}
  `;

  return affected > 0;
}

export async function rescheduleOutboxEvent(
  prisma: DbClient,
  params: {
    id: string;
    lockedBy: string;
    claimVersion: number;
    delayMs: number;
    lastError: string;
  },
): Promise<boolean> {
  const affected = await prisma.$executeRaw`
    UPDATE outbox_events
    SET next_attempt_at = NOW() + (${params.delayMs} * INTERVAL '1 millisecond'),
        locked_by = NULL,
        lease_expires_at = NULL,
        last_error = ${params.lastError},
        updated_at = NOW()
    WHERE id = ${params.id}
      AND status = 'PENDING'::"OutboxStatus"
      AND locked_by = ${params.lockedBy}
      AND claim_version = ${params.claimVersion}
  `;

  return affected > 0;
}

export async function failOutboxEventAndReview(
  prisma: DbClient,
  params: {
    id: string;
    lockedBy: string;
    claimVersion: number;
    aggregateType: string;
    aggregateId: string;
    lastError: string;
  },
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const outboxAffected = await tx.$executeRaw`
      UPDATE outbox_events
      SET status = 'FAILED'::"OutboxStatus",
          locked_by = NULL,
          lease_expires_at = NULL,
          last_error = ${params.lastError},
          updated_at = NOW()
      WHERE id = ${params.id}
        AND status = 'PENDING'::"OutboxStatus"
        AND locked_by = ${params.lockedBy}
        AND claim_version = ${params.claimVersion}
    `;

    if (outboxAffected === 0) {
      return false;
    }

    if (params.aggregateType === 'REVIEW') {
      const reviewError = `Outbox publish failed: ${params.lastError}`;
      await tx.$executeRaw`
        UPDATE reviews
        SET status = 'FAILED'::"ReviewStatus",
            error = ${reviewError},
            updated_at = NOW()
        WHERE id = ${params.aggregateId}
          AND status IN ('QUEUED'::"ReviewStatus", 'RETRY_WAIT'::"ReviewStatus")
      `;
    }

    return true;
  });
}

export async function purgeOldPublishedOutboxEvents(
  prisma: DbClient,
  params: { retentionDays: number },
): Promise<number> {
  return prisma.$executeRaw`
    DELETE FROM outbox_events
    WHERE status = 'PUBLISHED'::"OutboxStatus"
      AND published_at IS NOT NULL
      AND published_at < NOW() - (${params.retentionDays} * INTERVAL '1 day')
  `;
}
