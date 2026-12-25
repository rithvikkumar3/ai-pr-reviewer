import { ConfigValidationError, loadConfig } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createPostgresProbe, createRabbitMqProbe } from './db/readiness.js';
import { buildServer } from './http/server.js';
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

  if (config.RUN_MODE === 'api' || config.RUN_MODE === 'all') {
    server = await buildServer({
      config,
      logger,
      healthProbes: [
        createPostgresProbe(config.DATABASE_URL),
        createRabbitMqProbe(config.RABBITMQ_URL),
      ],
    });

    await server.listen({
      port: config.PORT,
      host: '0.0.0.0',
    });
  }

  if (config.RUN_MODE === 'worker' || config.RUN_MODE === 'all') {
    worker = startWorkerRuntime({ config, logger });
  }

  logger.info({ runMode: config.RUN_MODE, port: config.PORT }, 'Application started');
}

void main().catch((err: unknown) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
