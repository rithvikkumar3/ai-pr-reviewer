import type { FastifyInstance } from 'fastify';
import {
  WebhookAuthError,
  WebhookValidationError,
  type WebhookService,
} from '../../services/webhook.js';

export function registerWebhookRoutes(
  app: FastifyInstance,
  deps: { webhookService: WebhookService },
): void {
  void app.register((scoped, _opts, done) => {
    scoped.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer' },
      (_request, body, parseDone) => {
        parseDone(null, body);
      },
    );

    scoped.post('/webhooks/github', async (request, reply) => {
      const rawBody = Buffer.isBuffer(request.body)
        ? request.body
        : Buffer.from(typeof request.body === 'string' ? request.body : '', 'utf8');

      const deliveryId =
        typeof request.headers['x-github-delivery'] === 'string'
          ? request.headers['x-github-delivery']
          : undefined;
      const event =
        typeof request.headers['x-github-event'] === 'string'
          ? request.headers['x-github-event']
          : undefined;
      const signature =
        typeof request.headers['x-hub-signature-256'] === 'string'
          ? request.headers['x-hub-signature-256']
          : undefined;

      try {
        const result = await deps.webhookService.handleWebhook({
          deliveryId,
          event,
          signature,
          rawBody,
        });

        const statusCode = result.outcome === 'queued' ? 202 : 200;
        return reply.status(statusCode).send(result);
      } catch (err) {
        if (err instanceof WebhookAuthError) {
          request.log.warn({ deliveryId, event }, 'Rejected webhook with invalid signature');
          return reply.status(401).send({ error: err.message });
        }
        if (err instanceof WebhookValidationError) {
          request.log.warn({ deliveryId, event, err: err.message }, 'Invalid webhook payload');
          return reply.status(400).send({ error: err.message });
        }
        throw err;
      }
    });

    done();
  });
}
