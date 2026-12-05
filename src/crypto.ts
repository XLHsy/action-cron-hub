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
 * even when embedded inside surrounding prose or commands, so bots can delete the
 * message immediately instead of echoing or forwarding it to an external LLM.
 */
const EMBEDDED_SECRET_PATTERNS: readonly RegExp[] = [
  // GitHub Fine-Grained PAT
  /(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_-])/,
  // GitHub Classic / OAuth / User-to-Server / Server-to-Server / Refresh tokens
  /(?<![A-Za-z0-9_-])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/,
  // Telegram Bot Token (standalone, embedded, or inside https://api.telegram.org/bot<token>/...)
  /(?:(?<![A-Za-z0-9_-])|(?<=\/bot))\d{6,}:[A-Za-z0-9_-]{25,}(?![A-Za-z0-9_-])/,
  // Known LLM / API key prefixes with `sk-<provider>-...`
  /(?<![A-Za-z0-9_-])sk-(?:proj|ant|or|svcacct|admin|live|test)-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/,
  // Generic `sk-` API keys with an optional provider and a long alphanumeric body
  /(?<![A-Za-z0-9_-])sk-(?:[a-z0-9]{2,20}-)?[A-Za-z0-9]{20,}(?![A-Za-z0-9_-])/,
  // Generic `sk-` API keys containing hyphens/underscores when accompanied by uppercase letters or digits
  /(?<![A-Za-z0-9_-])sk-(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/,
  // Google API / Gemini keys
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{30,}(?![A-Za-z0-9_-])/,
];

export function isSensitiveSecretInput(text: string): boolean {
  if (!text) {
    return false;
  }
  return EMBEDDED_SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Validates that a URL is an explicit `https://` URL with a hostname, no embedded
 * userinfo credentials, and no ASCII control characters. Returns the normalized URL
 * string, or `null` if unsafe.
 */
export function sanitizeHttpsUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export const DEFAULT_MAX_JSON_BODY_BYTES = 128 * 1024;

export interface ReadJsonBodyOptions {
  maxBytes?: number;
  allowEmpty?: boolean;
  headers?: Record<string, string>;
}

export type ReadJsonBodyResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; response: Response };

/**
 * Reads and parses a JSON object request body with a strict byte ceiling, rejecting
 * oversized payloads with HTTP 413 and malformed / non-object JSON with HTTP 400.
 */
export async function readJsonBody(
  request: Request,
  options: ReadJsonBodyOptions = {},
): Promise<ReadJsonBodyResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BODY_BYTES;
  const headers = options.headers;

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (/^\d+$/.test(trimmedLength) && Number(trimmedLength) > maxBytes) {
      await request.body?.cancel().catch(() => {});
      return {
        ok: false,
        response: Response.json(
          { error: `Request body too large (max ${maxBytes} bytes)` },
          { status: 413, headers },
        ),
      };
    }
  }

  let rawBytes: Uint8Array;
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            response: Response.json(
              { error: `Request body too large (max ${maxBytes} bytes)` },
              { status: 413, headers },
            ),
          };
        }
        chunks.push(value);
      }
    } catch {
      return {
        ok: false,
        response: Response.json(
          { error: "Failed to read request body" },
          { status: 400, headers },
        ),
      };
    } finally {
      reader.releaseLock();
    }

    rawBytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      rawBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    rawBytes = new Uint8Array(0);
  }

  const text = new TextDecoder("utf-8").decode(rawBytes).trim();
  if (!text) {
    if (options.allowEmpty) {
      return { ok: true, data: {} };
    }
    return {
      ok: false,
      response: Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers },
      ),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: Response.json(
        { error: "Invalid JSON body" },
        { status: 400, headers },
      ),
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: Response.json(
        { error: "Request body must be a JSON object" },
        { status: 400, headers },
      ),
    };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}
