import { timingSafeEqual } from "node:crypto";

const PREFIX = "Bearer ";

export function isAuthorized(header: string | undefined, secret: string): boolean {
  if (!header || !header.startsWith(PREFIX)) return false;
  const provided = Buffer.from(header.slice(PREFIX.length));
  const expected = Buffer.from(secret);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}
