import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config/env.js';
import type { ReadinessProbe } from '../../db/readiness.js';

export interface HealthRouteDeps {
  config: Pick<AppConfig, 'RUN_MODE'>;
  healthProbes: readonly ReadinessProbe[];
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  app.get('/health', { config: { rateLimit: false } }, async (request, reply) => {
    const results = await Promise.allSettled(
      deps.healthProbes.map(async (probe) => {
        await probe.check();
        return probe.name;
      }),
    );

    const services: Record<string, 'up' | 'down'> = {};
    let allUp = true;

    deps.healthProbes.forEach((probe, index) => {
      const result = results[index];
      if (result && result.status === 'fulfilled') {
        services[probe.name] = 'up';
      } else {
        allUp = false;
        services[probe.name] = 'down';
        const reason: unknown =
          result && result.status === 'rejected' ? result.reason : 'Unknown error';
        request.log.warn({ service: probe.name, err: reason }, 'Service health check failed');
      }
    });

    const payload = {
      status: allUp ? ('up' as const) : ('down' as const),
      mode: deps.config.RUN_MODE,
      uptimeSeconds: Math.floor(process.uptime()),
      services,
    };

    return reply.status(allUp ? 200 : 503).send(payload);
  });
}
