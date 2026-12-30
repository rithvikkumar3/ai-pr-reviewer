import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyGitHubSignature } from '../../src/providers/githubWebhook.js';

function sign(body: Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

describe('verifyGitHubSignature', () => {
  const secret = 'test-webhook-secret-value';
  const payload = Buffer.from(JSON.stringify({ hello: 'world' }), 'utf8');

  it('accepts a valid SHA-256 signature', () => {
    const header = sign(payload, secret);
    expect(verifyGitHubSignature(payload, header, secret)).toBe(true);
  });

  it('rejects missing, malformed, or wrong-length signatures', () => {
    expect(verifyGitHubSignature(payload, undefined, secret)).toBe(false);
    expect(verifyGitHubSignature(payload, 'sha1=abc', secret)).toBe(false);
    expect(verifyGitHubSignature(payload, 'sha256=not-valid-hex', secret)).toBe(false);
    expect(verifyGitHubSignature(payload, 'sha256=abcd', secret)).toBe(false);
  });

  it('rejects a tampered body or mismatched secret', () => {
    const header = sign(payload, secret);
    const tampered = Buffer.from(JSON.stringify({ hello: 'evil' }), 'utf8');
    expect(verifyGitHubSignature(tampered, header, secret)).toBe(false);
    expect(verifyGitHubSignature(payload, header, 'different-secret-value')).toBe(false);
  });
});
