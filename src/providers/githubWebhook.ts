import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const SHA256_PREFIX = 'sha256=';

/**
 * Verifies GitHub's X-Hub-Signature-256 header against the raw request body
 * using a constant-time comparison.
 */
export function verifyGitHubSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith(SHA256_PREFIX)) {
    return false;
  }

  const providedHex = signatureHeader.slice(SHA256_PREFIX.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }

  const expectedDigest = createHmac('sha256', webhookSecret).update(rawBody).digest();
  const providedDigest = Buffer.from(providedHex, 'hex');

  if (expectedDigest.length !== providedDigest.length) {
    return false;
  }

  return timingSafeEqual(expectedDigest, providedDigest);
}

export function hashWebhookPayload(rawBody: Buffer): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

const installationAccountSchema = z.object({
  login: z.string().min(1),
  type: z.string().min(1),
});

const repositoryStubSchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().min(1),
  default_branch: z.string().min(1).optional().default('main'),
});

export const installationWebhookSchema = z.object({
  action: z.string().min(1),
  installation: z.object({
    id: z.number().int().positive(),
    account: installationAccountSchema,
  }),
  repositories: z.array(repositoryStubSchema).optional().default([]),
});

export const installationRepositoriesWebhookSchema = z.object({
  action: z.enum(['added', 'removed']),
  installation: z.object({
    id: z.number().int().positive(),
    account: installationAccountSchema.optional(),
  }),
  repositories_added: z.array(repositoryStubSchema).optional().default([]),
  repositories_removed: z
    .array(
      z.object({
        id: z.number().int().positive(),
        full_name: z.string().min(1),
      }),
    )
    .optional()
    .default([]),
});

export const pullRequestWebhookSchema = z.object({
  action: z.string().min(1),
  number: z.number().int().positive(),
  installation: z.object({
    id: z.number().int().positive(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(1),
    default_branch: z.string().min(1).optional().default('main'),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    title: z.string(),
    html_url: z.string().url(),
    state: z.string().min(1),
    head: z.object({
      sha: z.string().min(7),
    }),
  }),
});

export type InstallationWebhookPayload = z.infer<typeof installationWebhookSchema>;
export type InstallationRepositoriesWebhookPayload = z.infer<
  typeof installationRepositoriesWebhookSchema
>;
export type PullRequestWebhookPayload = z.infer<typeof pullRequestWebhookSchema>;
