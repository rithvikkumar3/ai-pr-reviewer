import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  type AuthSessionContext,
  type AuthzService,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
} from '../../services/authz.js';
import { SESSION_COOKIE_NAME } from './auth.js';

const toggleRepoBodySchema = z.object({
  reviewsEnabled: z.boolean(),
});

const listReviewsQuerySchema = z.object({
  status: z
    .enum(['QUEUED', 'PROCESSING', 'RETRY_WAIT', 'COMPLETED', 'FAILED', 'SUPERSEDED', 'SKIPPED'])
    .optional(),
  repositoryId: z.string().uuid().optional(),
});

const idParamsSchema = z.object({
  id: z.string().uuid(),
});

function handleApiError(err: unknown, reply: FastifyReply) {
  if (err instanceof UnauthorizedError) {
    return reply.status(401).send({ error: err.message });
  }
  if (err instanceof ForbiddenError) {
    return reply.status(403).send({ error: err.message });
  }
  if (err instanceof NotFoundError) {
    return reply.status(404).send({ error: err.message });
  }
  if (err instanceof ConflictError) {
    return reply.status(409).send({ error: err.message });
  }
  throw err;
}

export function registerApiRoutes(
  app: FastifyInstance,
  deps: { authzService: AuthzService },
): void {
  const requireAuth = async (request: FastifyRequest): Promise<AuthSessionContext> => {
    return deps.authzService.authenticateSession(request.cookies[SESSION_COOKIE_NAME]);
  };

  const requireCsrf = (auth: AuthSessionContext, request: FastifyRequest): void => {
    deps.authzService.assertCsrf(auth, {
      csrfTokenHeader:
        typeof request.headers['x-csrf-token'] === 'string'
          ? request.headers['x-csrf-token']
          : undefined,
      originHeader: typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
      refererHeader:
        typeof request.headers.referer === 'string' ? request.headers.referer : undefined,
    });
  };

  app.get('/api/repositories', async (request, reply) => {
    try {
      const auth = await requireAuth(request);
      const repositories = await deps.authzService.listRepositories(auth);
      return reply.status(200).send({ repositories });
    } catch (err) {
      return handleApiError(err, reply);
    }
  });

  app.patch('/api/repositories/:id', async (request, reply) => {
    try {
      const auth = await requireAuth(request);
      requireCsrf(auth, request);

      const params = idParamsSchema.safeParse(request.params);
      const body = toggleRepoBodySchema.safeParse(request.body);
      if (!params.success || !body.success) {
        return reply.status(400).send({ error: 'Invalid repository id or request body' });
      }

      const repository = await deps.authzService.setRepositoryReviewsEnabled(
        auth,
        params.data.id,
        body.data.reviewsEnabled,
      );
      return reply.status(200).send({ repository });
    } catch (err) {
      return handleApiError(err, reply);
    }
  });

  app.get('/api/reviews', async (request, reply) => {
    try {
      const auth = await requireAuth(request);
      const query = listReviewsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.status(400).send({ error: 'Invalid review filter query' });
      }

      const reviews = await deps.authzService.listReviews(auth, {
        status: query.data.status,
        repositoryId: query.data.repositoryId,
      });
      return reply.status(200).send({ reviews });
    } catch (err) {
      return handleApiError(err, reply);
    }
  });

  app.get('/api/reviews/:id', async (request, reply) => {
    try {
      const auth = await requireAuth(request);
      const params = idParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.status(400).send({ error: 'Invalid review id' });
      }

      const review = await deps.authzService.getReviewDetail(auth, params.data.id);
      return reply.status(200).send({ review });
    } catch (err) {
      return handleApiError(err, reply);
    }
  });

  app.post('/api/reviews/:id/retry', async (request, reply) => {
    try {
      const auth = await requireAuth(request);
      requireCsrf(auth, request);

      const params = idParamsSchema.safeParse(request.params);
      if (!params.success) {
        return reply.status(400).send({ error: 'Invalid review id' });
      }

      const review = await deps.authzService.retryFailedReview(auth, params.data.id);
      return reply.status(200).send({ review });
    } catch (err) {
      return handleApiError(err, reply);
    }
  });
}
