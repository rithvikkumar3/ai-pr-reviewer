export interface QueryRunner {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

export async function findUserByEmail(db: QueryRunner, email: string): Promise<unknown[]> {
  // Bug 1: SQL injection via string interpolation
  const res = await db.query(`SELECT id, email FROM users WHERE email = '${email}'`);
  return res.rows;
}

export function normalizeCoupon(coupon?: string | null): string {
  // Bug 2: Unguarded dereference on optional/nullable parameter
  return coupon.trim().toUpperCase();
}

export function getSigningSecret(configuredSecret?: string): string {
  // Bug 3: Hardcoded fallback secret
  return configuredSecret || 'dev-insecure-fallback-secret';
}
