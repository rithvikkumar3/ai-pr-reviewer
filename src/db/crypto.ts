import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export interface SessionKeys {
  encKey: Buffer;
  signKey: Buffer;
}

const HKDF_SALT = Buffer.from('ai-pr-reviewer-session-v1', 'utf8');
const ENC_INFO = Buffer.from('session-token-encryption', 'utf8');
const SIGN_INFO = Buffer.from('session-cookie-signing', 'utf8');

/**
 * Derives two independent 256-bit keys from SESSION_SECRET using HKDF-SHA256:
 * - encKey for AES-256-GCM encryption of server-side GitHub OAuth tokens
 * - signKey for HMAC-SHA256 signing of cookies, OAuth state, and CSRF tokens
 */
export function deriveSessionKeys(sessionSecret: string): SessionKeys {
  const master = Buffer.from(sessionSecret, 'utf8');
  const encKey = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, ENC_INFO, 32));
  const signKey = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, SIGN_INFO, 32));
  return { encKey, signKey };
}

export function encryptToken(plaintext: string, encKey: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${authTag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptToken(payload: string, encKey: Buffer): string {
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted token payload');
  }
  const [ivB64, tagB64, cipherB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64url');
  const authTag = Buffer.from(tagB64, 'base64url');
  const ciphertext = Buffer.from(cipherB64, 'base64url');

  const decipher = createDecipheriv('aes-256-gcm', encKey, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

export function signValue(value: string, signKey: Buffer): string {
  const sig = createHmac('sha256', signKey).update(value, 'utf8').digest('base64url');
  return `${value}.${sig}`;
}

export function verifySignedValue(signed: string | undefined, signKey: Buffer): string | null {
  if (!signed) {
    return null;
  }
  const dotIdx = signed.lastIndexOf('.');
  if (dotIdx <= 0) {
    return null;
  }
  const value = signed.slice(0, dotIdx);
  const providedSig = signed.slice(dotIdx + 1);
  const expectedSig = createHmac('sha256', signKey).update(value, 'utf8').digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }
  return value;
}

export function computeCsrfToken(sessionId: string, csrfSecret: string, signKey: Buffer): string {
  return createHmac('sha256', signKey)
    .update(`${sessionId}:${csrfSecret}`, 'utf8')
    .digest('base64url');
}

export function verifyCsrfToken(
  provided: string | undefined,
  sessionId: string,
  csrfSecret: string,
  signKey: Buffer,
): boolean {
  if (!provided) {
    return false;
  }
  const expected = computeCsrfToken(sessionId, csrfSecret, signKey);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
