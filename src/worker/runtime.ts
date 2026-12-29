import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import type { DatabaseHandle } from '../db/client.js';
import { OctokitGitHubProvider } from '../providers/github.js';
import type { QueueProvider } from '../providers/interfaces.js';
import { OpenAiCompatibleLlmProvider } from '../providers/llm.js';
import { ReviewService } from '../services/review.js';
import { ReviewConsumer, type ReviewProcessor } from './consumer.js';
import { OutboxPublisher } from './outbox.js';
import { RecoveryService } from './recovery.js';

export interface WorkerRuntime {
  stop(): Promise<void>;
}

export async function startWorkerRuntime(deps: {
  config: AppConfig;
  db: DatabaseHandle;
  queue: QueueProvider;
  logger: Logger;
  processor?: ReviewProcessor;
}): Promise<WorkerRuntime> {
  const workerLogger = deps.logger.child({ component: 'worker' });

  const processor =
    deps.processor ??
    new ReviewService({
      prisma: deps.db.prisma,
      github: new OctokitGitHubProvider({
        appId: deps.config.GITHUB_APP_ID,
        privateKey: deps.config.GITHUB_PRIVATE_KEY,
        logger: deps.logger,
      }),
      llm: new OpenAiCompatibleLlmProvider({
        primary: {
          baseUrl: deps.config.LLM_PRIMARY_BASE_URL,
          apiKey: deps.config.LLM_PRIMARY_API_KEY,
          model: deps.config.LLM_PRIMARY_MODEL,
        },
        fallback: {
          baseUrl: deps.config.LLM_FALLBACK_BASE_URL,
          apiKey: deps.config.LLM_FALLBACK_API_KEY,
          model: deps.config.LLM_FALLBACK_MODEL,
        },
        timeoutMs: deps.config.LLM_TIMEOUT_MS,
        logger: deps.logger,
      }),
      maxDiffChars: deps.config.MAX_DIFF_CHARS,
      maxDiffTokens: deps.config.MAX_DIFF_TOKENS,
      maxFilesPerPr: deps.config.MAX_FILES_PER_PR,
    });

  const outbox = new OutboxPublisher({
    prisma: deps.db.prisma,
    queue: deps.queue,
    logger: deps.logger,
    pollIntervalMs: deps.config.OUTBOX_POLL_INTERVAL_MS,
    maxAttempts: deps.config.MAX_OUTBOX_ATTEMPTS,
    retentionDays: deps.config.OUTBOX_RETENTION_DAYS,
  });

  const recovery = new RecoveryService({
    prisma: deps.db.prisma,
    queue: deps.queue,
    logger: deps.logger,
    intervalMs: deps.config.RECOVERY_INTERVAL_MS,
    maxJobAttempts: deps.config.MAX_JOB_ATTEMPTS,
  });

  const consumer = new ReviewConsumer({
    prisma: deps.db.prisma,
    queue: deps.queue,
    processor,
    logger: deps.logger,
    leaseMs: deps.config.LEASE_DURATION_MS,
    maxJobAttempts: deps.config.MAX_JOB_ATTEMPTS,
  });

  outbox.start();
  recovery.start();
  await consumer.start(1);

  workerLogger.info(
    'Worker runtime started (outbox publisher + lease recovery + RabbitMQ consumer)',
  );

  return {
    async stop(): Promise<void> {
      await outbox.stop();
      await recovery.stop();
      await consumer.stop();
      workerLogger.info('Worker runtime stopped');
    },
  };
}
