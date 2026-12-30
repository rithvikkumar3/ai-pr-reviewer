import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { buildServer } from '../../src/http/server.js';
import type { ReadinessProbe } from '../../src/db/readiness.js';

function createTestServer(probes: ReadinessProbe[]) {
  const logger = pino({ level: 'silent' });
  return buildServer({
    config: {
      NODE_ENV: 'test',
      PORT: 3000,
      RUN_MODE: 'all',
    },
    logger,
    healthProbes: probes,
  });
}

describe('health route', () => {
  it('GET /health returns 200 and overall up when all services are up', async () => {
    const app = await createTestServer([
      { name: 'postgres', check: () => Promise.resolve() },
      { name: 'rabbitmq', check: () => Promise.resolve() },
    ]);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'up',
      mode: 'all',
      services: {
        postgres: 'up',
        rabbitmq: 'up',
      },
    });
    expect(res.headers['x-content-type-options']).toBe('nosniff');

    await app.close();
  });

  it('GET /health returns 503 and overall down when even one service is down', async () => {
    const app = await createTestServer([
      { name: 'postgres', check: () => Promise.resolve() },
      {
        name: 'rabbitmq',
        check: () => Promise.reject(new Error('ECONNREFUSED')),
      },
    ]);

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: 'down',
      mode: 'all',
      services: {
        postgres: 'up',
        rabbitmq: 'down',
      },
    });

    await app.close();
  });

  it('GET /ready is not exposed because only /health exists', async () => {
    const app = await createTestServer([]);
    const res = await app.inject({ method: 'GET', url: '/ready' });

    expect(res.statusCode).toBe(404);

    await app.close();
  });
});
