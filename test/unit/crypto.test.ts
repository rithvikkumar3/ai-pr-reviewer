import { describe, expect, it } from 'vitest';
import {
  computeCsrfToken,
  decryptToken,
  deriveSessionKeys,
  encryptToken,
  signValue,
  verifyCsrfToken,
  verifySignedValue,
} from '../../src/db/crypto.js';

describe('session crypto and HKDF key separation', () => {
  const secret = '0123456789abcdef0123456789abcdef';

  it('derives independent 256-bit encryption and signing keys', () => {
    const keys = deriveSessionKeys(secret);
    expect(keys.encKey).toHaveLength(32);
    expect(keys.signKey).toHaveLength(32);
    expect(keys.encKey.equals(keys.signKey)).toBe(false);
  });

  it('encrypts and decrypts GitHub tokens with AES-256-GCM and rejects tampering', () => {
    const { encKey } = deriveSessionKeys(secret);
    const token = 'ghu_example_secret_token_12345';
    const sealed = encryptToken(token, encKey);

    expect(sealed).not.toContain(token);
    expect(decryptToken(sealed, encKey)).toBe(token);

    const parts = sealed.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -2)}AA`;
    expect(() => decryptToken(tampered, encKey)).toThrow();
  });

  it('signs and verifies cookie values and CSRF tokens safely', () => {
    const { signKey } = deriveSessionKeys(secret);
    const signed = signValue('session-123', signKey);
    expect(verifySignedValue(signed, signKey)).toBe('session-123');
    expect(verifySignedValue(`${signed}x`, signKey)).toBeNull();
    expect(verifySignedValue(undefined, signKey)).toBeNull();

    const csrf = computeCsrfToken('session-123', 'csrf-secret', signKey);
    expect(verifyCsrfToken(csrf, 'session-123', 'csrf-secret', signKey)).toBe(true);
    expect(verifyCsrfToken(csrf, 'session-999', 'csrf-secret', signKey)).toBe(false);
    expect(verifyCsrfToken(undefined, 'session-123', 'csrf-secret', signKey)).toBe(false);
  });
});
