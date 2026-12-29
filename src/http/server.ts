import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import type { ReadinessProbe } from '../db/readiness.js';
import type { AuthzService } from '../services/authz.js';
import type { WebhookService } from '../services/webhook.js';
import { registerApiRoutes } from './routes/api.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerWebhookRoutes } from './routes/webhooks.js';

export interface ServerDeps {
  config: Pick<AppConfig, 'NODE_ENV' | 'PORT' | 'RUN_MODE'> & { APP_BASE_URL?: string };
  logger: Logger;
  healthProbes: readonly ReadinessProbe[];
  webhookService?: WebhookService;
  authzService?: AuthzService;
  webDistDir?: string;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const logger: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: 1_048_576, // 1 MiB request size limit
    trustProxy: true,
  });

  const appBaseUrl = deps.config.APP_BASE_URL ?? 'http://localhost:3000';
  const isHttps = appBaseUrl.startsWith('https://');

  await app.register(helmet, {
    hsts: isHttps ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https://avatars.githubusercontent.com'],
        connectSrc: ["'self'"],
        upgradeInsecureRequests: isHttps ? [] : null,
      },
    },
  });
  await app.register(cookie);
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

  if (deps.authzService) {
    registerAuthRoutes(app, {
      authzService: deps.authzService,
      appBaseUrl: deps.config.APP_BASE_URL ?? 'http://localhost:3000',
    });
    registerApiRoutes(app, {
      authzService: deps.authzService,
    });
  }

  const staticDir = deps.webDistDir ?? path.resolve(process.cwd(), 'web', 'dist');
  if (existsSync(staticDir)) {
    await app.register(fastifyStatic, {
      root: staticDir,
      wildcard: false,
    });

    app.setNotFoundHandler((request, reply) => {
      const url = request.raw.url ?? '';
      if (
        url.startsWith('/api/') ||
        url.startsWith('/auth/') ||
        url.startsWith('/webhooks/') ||
        url === '/health' ||
        url === '/ready'
      ) {
        return reply.status(404).send({ error: 'Not found' });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
