import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type AuthzService, ForbiddenError, UnauthorizedError } from '../../services/authz.js';

export const SESSION_COOKIE_NAME = 'ai_pr_session';
export const OAUTH_STATE_COOKIE_NAME = 'ai_pr_oauth_state';

const callbackQuerySchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { authzService: AuthzService; appBaseUrl: string },
): void {
  const secureCookie = deps.appBaseUrl.startsWith('https://');

  app.get('/auth/github', async (_request, reply) => {
    const { authorizeUrl, signedStateCookie } = deps.authzService.createOAuthLoginRequest();

    reply.setCookie(OAUTH_STATE_COOKIE_NAME, signedStateCookie, {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      path: '/',
      maxAge: 600,
    });

    return reply.redirect(authorizeUrl);
  });

  app.get('/auth/github/callback', async (request, reply) => {
    const parsed = callbackQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Missing code or state parameter' });
    }

    const signedStateCookie = request.cookies[OAUTH_STATE_COOKIE_NAME];
    reply.clearCookie(OAUTH_STATE_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookie,
      path: '/',
    });

    try {
      const result = await deps.authzService.completeOAuthCallback({
        code: parsed.data.code,
        state: parsed.data.state,
        signedStateCookie,
      });

      reply.setCookie(SESSION_COOKIE_NAME, result.signedSessionCookie, {
        httpOnly: true,
        sameSite: 'lax',
        secure: secureCookie,
        path: '/',
        expires: result.expiresAt,
      });

      const accept = request.headers.accept ?? '';
      if (accept.includes('application/json')) {
        return reply.status(200).send({
          user: result.user,
          csrfToken: result.csrfToken,
        });
      }
      return reply.redirect('/repositories');
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return reply.status(401).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/auth/me', async (request, reply) => {
    try {
      const auth = await deps.authzService.authenticateSession(
        request.cookies[SESSION_COOKIE_NAME],
      );
      return reply.status(200).send({
        user: auth.user,
        csrfToken: auth.csrfToken,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return reply.status(401).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/auth/logout', async (request, reply) => {
    try {
      const auth = await deps.authzService.authenticateSession(
        request.cookies[SESSION_COOKIE_NAME],
      );
      deps.authzService.assertCsrf(auth, {
        csrfTokenHeader:
          typeof request.headers['x-csrf-token'] === 'string'
            ? request.headers['x-csrf-token']
            : undefined,
        originHeader:
          typeof request.headers.origin === 'string' ? request.headers.origin : undefined,
        refererHeader:
          typeof request.headers.referer === 'string' ? request.headers.referer : undefined,
      });

      await deps.authzService.logout(auth.sessionId);
      reply.clearCookie(SESSION_COOKIE_NAME, {
        httpOnly: true,
        sameSite: 'lax',
        secure: secureCookie,
        path: '/',
      });
      return reply.status(200).send({ ok: true });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return reply.status(401).send({ error: err.message });
      }
      if (err instanceof ForbiddenError) {
        return reply.status(403).send({ error: err.message });
      }
      throw err;
    }
  });
}
