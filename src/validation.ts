const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, number>(
  BASE58_ALPHABET.split("").map((char, idx) => [char, idx]),
);

/**
 * Decodes a Base58 string into raw bytes. Returns null if any character is outside
 * the Bitcoin/Solana Base58 alphabet.
 */
export function decodeBase58(input: string): Uint8Array | null {
  if (!input || typeof input !== "string") {
    return null;
  }
  const bytes: number[] = [0];
  for (let i = 0; i < input.length; i += 1) {
    const value = BASE58_MAP.get(input[i]);
    if (value === undefined) {
      return null;
    }
    let carry = value;
    for (let j = 0; j < bytes.length; j += 1) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }

  let leadingZeros = 0;
  for (let i = 0; i < input.length && input[i] === "1"; i += 1) {
    leadingZeros += 1;
  }

  const trimmed =
    bytes.length === 1 && bytes[0] === 0 && leadingZeros > 0 ? [] : bytes.reverse();
  const result = new Uint8Array(leadingZeros + trimmed.length);
  result.set(trimmed, leadingZeros);
  return result;
}

/**
 * Validates that a string is a canonical 32-byte Solana Ed25519 address (mint or pubkey).
 */
export function isValidSolanaAddress(address: string): boolean {
  if (typeof address !== "string") {
    return false;
  }
  const trimmed = address.trim();
  if (trimmed.length < 32 || trimmed.length > 44) {
    return false;
  }
  const decoded = decodeBase58(trimmed);
  return decoded !== null && decoded.length === 32;
}

export function assertValidSolanaAddress(address: string, label = "Solana mint address"): string {
  const trimmed = typeof address === "string" ? address.trim() : "";
  if (!isValidSolanaAddress(trimmed)) {
    throw new Error(
      `Invalid ${label}: "${redactSecrets(trimmed.slice(0, 64))}". Expected a 32-byte Base58 Solana public key.`,
    );
  }
  return trimmed;
}

export function assertPositiveFiniteNumber(value: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid ${label}: expected a finite positive number.`);
  }
  return value;
}

export function parseOptionalPositiveNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return parsed;
}

export function parseOptionalFiniteNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return parsed;
}

const SENSITIVE_QUERY_KEYS = new Set([
  "x_cg_pro_api_key",
  "x_cg_demo_api_key",
  "api_key",
  "apikey",
  "key",
  "token",
  "secret",
  "authorization",
]);

/**
 * Strips any credential-bearing query parameters before embedding a URL in citation receipts or logs.
 */
export function sanitizeUrlForCitation(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    return parsed.toString();
  } catch {
    return redactSecrets(rawUrl);
  }
}

/**
 * Redacts CoinGecko keys, bearer tokens, and common secret formats from error logs or user output.
 */
export function redactSecrets(text: string): string {
  if (!text) {
    return "";
  }
  return text
    .replace(/\bCG-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_CG_KEY]")
    .replace(/(x-cg-(?:pro|demo)-api-key\s*[:=]\s*)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/(api[_-]?key\s*[:=]\s*)[^\s"',}&]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
}
