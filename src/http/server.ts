import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import type { ReadinessProbe } from '../db/readiness.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import type { WebhookService } from '../services/webhook.js';

export interface ServerDeps {
  config: Pick<AppConfig, 'NODE_ENV' | 'PORT' | 'RUN_MODE'>;
  logger: Logger;
  healthProbes: readonly ReadinessProbe[];
  webhookService?: WebhookService;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const logger: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: 1_048_576, // 1 MiB request size limit
  });

  await app.register(helmet);
  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  registerHealthRoutes(app, {
    config: deps.config,
    healthProbes: deps.healthProbes,
  });

  if (deps.webhookService) {
    registerWebhookRoutes(app, {
      webhookService: deps.webhookService,
    });
  }

  return app;
}
