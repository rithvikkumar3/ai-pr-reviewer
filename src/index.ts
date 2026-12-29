import { ConfigValidationError, loadConfig } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createDatabase } from './db/client.js';
import { createPrismaProbe, createQueueProbe, createRabbitMqProbe } from './db/readiness.js';
import { buildServer } from './http/server.js';
import { OctokitGitHubAuthProvider } from './providers/github.js';
import { RabbitMqProvider } from './providers/rabbitmq.js';
import { AuthzService } from './services/authz.js';
import { WebhookService } from './services/webhook.js';
import { startWorkerRuntime, type WorkerRuntime } from './worker/runtime.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigValidationError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const logger = createLogger(config);
  const db = createDatabase({ databaseUrl: config.DATABASE_URL, logger });
  const queue =
    config.RUN_MODE === 'worker' || config.RUN_MODE === 'all'
      ? new RabbitMqProvider({ url: config.RABBITMQ_URL, logger })
      : null;

  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  let worker: WorkerRuntime | undefined;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Received shutdown signal');

    try {
      if (server) {
        await server.close();
      }
      if (worker) {
        await worker.stop();
      }
      if (queue) {
        await queue.close();
      }
      await db.close();
      logger.info('Graceful shutdown completed');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  if (queue) {
    await queue.connect();
  }

  if (config.RUN_MODE === 'api' || config.RUN_MODE === 'all') {
    const webhookService = new WebhookService({
      prisma: db.prisma,
      webhookSecret: config.GITHUB_WEBHOOK_SECRET,
      maxReviewsPerDay: config.MAX_REVIEWS_PER_DAY,
      logger,
    });

    const githubAuth = new OctokitGitHubAuthProvider({
      clientId: config.GITHUB_CLIENT_ID,
      clientSecret: config.GITHUB_CLIENT_SECRET,
      logger,
    });

    const authzService = new AuthzService({
      prisma: db.prisma,
      githubAuth,
      clientId: config.GITHUB_CLIENT_ID,
      appBaseUrl: config.APP_BASE_URL,
      sessionSecret: config.SESSION_SECRET,
      sessionTtlHours: config.SESSION_TTL_HOURS,
      logger,
    });

    server = await buildServer({
      config,
      logger,
      healthProbes: [
        createPrismaProbe(db),
        queue ? createQueueProbe(queue) : createRabbitMqProbe(config.RABBITMQ_URL),
      ],
      webhookService,
      authzService,
    });

    await server.listen({
      port: config.PORT,
      host: '0.0.0.0',
    });
  }

  if (config.RUN_MODE === 'worker' || config.RUN_MODE === 'all') {
    if (!queue) {
      throw new Error('RabbitMQ provider must be initialized in worker mode');
    }
    worker = await startWorkerRuntime({
      config,
      db,
      queue,
      logger,
    });
  }

  logger.info({ runMode: config.RUN_MODE, port: config.PORT }, 'Application started');
}

void main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
