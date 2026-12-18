import crypto from 'node:crypto';

/** Admin token check (constant-time). Admin endpoints are disabled entirely if ADMIN_TOKEN is unset or a placeholder. */
export function isAdmin(header: string | undefined): boolean {
  const token = process.env.ADMIN_TOKEN;
  if (!token || token.startsWith('change-me') || token.length < 16 || !header?.startsWith('Bearer ')) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
