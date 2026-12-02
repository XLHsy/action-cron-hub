import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";

/**
 * Constant-time secret verification using Web Crypto SHA-256 + timingSafeEqual.
 * Uses Cloudflare Workers' `crypto.subtle.timingSafeEqual` in workerd and
 * falls back to `node:crypto` `timingSafeEqual` under Node.js test runtimes.
 */
export async function verifySecretToken(
  provided: string | null | undefined,
  expected: string | null | undefined,
): Promise<boolean> {
  if (!provided || !expected) {
    return false;
  }

  const encoder = new TextEncoder();
  const [providedDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);

  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(providedDigest, expectedDigest);
  }

  return nodeTimingSafeEqual(
    new Uint8Array(providedDigest),
    new Uint8Array(expectedDigest),
  );
}
