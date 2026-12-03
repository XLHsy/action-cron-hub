/**
 * Constant-time secret verification using Web Crypto SHA-256 + timingSafeEqual.
 * Uses Cloudflare Workers' native `crypto.subtle.timingSafeEqual` in workerd and
 * falls back to a fixed-32-byte digest bitwise comparison under test runtimes.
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

  const a = new Uint8Array(providedDigest);
  const b = new Uint8Array(expectedDigest);
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

/**
 * Detects accidentally pasted secrets (GitHub PATs, Telegram Bot tokens, LLM API keys)
 * so bots can delete the message immediately instead of echoing or forwarding to an LLM.
 */
export function isSensitiveSecretInput(text: string): boolean {
  const t = text.trim();
  return (
    /^github_pat_[A-Za-z0-9_]{20,}$/.test(t) ||
    /^gh[pousr]_[A-Za-z0-9]{20,}$/.test(t) ||
    /^\d{6,}:[A-Za-z0-9_-]{25,}$/.test(t) ||
    /^sk-[A-Za-z0-9_-]{20,}$/.test(t)
  );
}
