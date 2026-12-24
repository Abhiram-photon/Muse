import { createHash, timingSafeEqual } from "node:crypto";

/** Constant-time token comparison. Hashing first means neither length nor
 *  content leaks through timing. */
export function tokenEquals(presented: string | undefined | null, expected: string): boolean {
  if (!presented) return false;
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
