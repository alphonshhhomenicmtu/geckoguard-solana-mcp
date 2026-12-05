import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashCanonicalJson, sha256Hex, stableStringify } from "../src/hash.js";
import { KNOWN_MINTS } from "../src/fixtures.js";
import {
  assertPositiveFiniteNumber,
  assertValidSolanaAddress,
  decodeBase58,
  isValidSolanaAddress,
  redactSecrets,
  sanitizeUrlForCitation,
} from "../src/validation.js";

describe("Isomorphic SHA-256 & canonical JSON hashing", () => {
  it("matches Node crypto SHA-256 on empty string", () => {
    const expected = createHash("sha256").update("").digest("hex");
    expect(sha256Hex("")).toBe(expected);
  });

  it("matches Node crypto SHA-256 on standard NIST 'abc' vector", () => {
    const expected = createHash("sha256").update("abc").digest("hex");
    expect(sha256Hex("abc")).toBe(expected);
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("matches Node crypto SHA-256 on multi-block UTF-8 payloads", () => {
    const payload = "GeckoGuard Solana pre-trade guardrail receipt ".repeat(40) + "§±Ω";
    const expected = createHash("sha256").update(payload, "utf8").digest("hex");
    expect(sha256Hex(payload)).toBe(expected);
  });

  it("produces key-order-invariant canonical JSON strings and hashes", () => {
    const a = { z: 1, a: { d: 4, b: 2 }, list: [3, 1, 2], skip: undefined };
    const b = { a: { b: 2, d: 4 }, list: [3, 1, 2], z: 1 };
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(hashCanonicalJson(a)).toBe(hashCanonicalJson(b));
  });

  it("distinguishes different array orderings in canonical hash", () => {
    expect(hashCanonicalJson({ arr: [1, 2] })).not.toBe(hashCanonicalJson({ arr: [2, 1] }));
  });
});

describe("Solana Base58 address & numeric validation", () => {
  it("accepts canonical Solana SPL token mints and System Program address", () => {
    expect(isValidSolanaAddress(KNOWN_MINTS.SOL)).toBe(true);
    expect(isValidSolanaAddress(KNOWN_MINTS.JUP)).toBe(true);
    expect(isValidSolanaAddress(KNOWN_MINTS.BONK)).toBe(true);
    expect(isValidSolanaAddress(KNOWN_MINTS.WIF)).toBe(true);
    expect(isValidSolanaAddress(KNOWN_MINTS.RUG_DRILL)).toBe(true);
    expect(isValidSolanaAddress("11111111111111111111111111111111")).toBe(true);
  });

  it("decodes System Program address into 32 zero bytes", () => {
    const decoded = decodeBase58("11111111111111111111111111111111");
    expect(decoded).not.toBeNull();
    expect(decoded?.length).toBe(32);
    expect(decoded?.every((b) => b === 0)).toBe(true);
  });

  it("rejects addresses containing forbidden Base58 characters (0, O, I, l)", () => {
    expect(isValidSolanaAddress("0OIl1111111111111111111111111111111111111111")).toBe(false);
    expect(isValidSolanaAddress("JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDv0N")).toBe(false);
  });

  it("rejects Ethereum 0x addresses, empty strings, and short/overlong keys", () => {
    expect(isValidSolanaAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48")).toBe(false);
    expect(isValidSolanaAddress("")).toBe(false);
    expect(isValidSolanaAddress("So11111111111111")).toBe(false);
    expect(isValidSolanaAddress("So11111111111111111111111111111111111111112EXTRA")).toBe(false);
  });

  it("rejects Base58 strings that decode to 31 or 33 bytes instead of 32 bytes", () => {
    expect(isValidSolanaAddress("1".repeat(31))).toBe(false);
    expect(isValidSolanaAddress("1".repeat(33))).toBe(false);
  });

  it("trims valid addresses and throws on invalid addresses in assertValidSolanaAddress", () => {
    expect(assertValidSolanaAddress(`  ${KNOWN_MINTS.JUP}  `)).toBe(KNOWN_MINTS.JUP);
    expect(() => assertValidSolanaAddress("invalid-mint")).toThrow(/Invalid Solana mint address/);
  });

  it("validates finite positive numbers strictly", () => {
    expect(assertPositiveFiniteNumber(0.000001, "price")).toBe(0.000001);
    expect(() => assertPositiveFiniteNumber(0, "price")).toThrow();
    expect(() => assertPositiveFiniteNumber(-5, "price")).toThrow();
    expect(() => assertPositiveFiniteNumber(Number.NaN, "price")).toThrow();
    expect(() => assertPositiveFiniteNumber(Number.POSITIVE_INFINITY, "price")).toThrow();
  });
});

describe("Secret redaction and citation URL sanitization", () => {
  it("redacts CoinGecko CG-* keys from log strings", () => {
    const raw = "Upstream error with key CG-AbCdEf1234567890xyz failed";
    const cleaned = redactSecrets(raw);
    expect(cleaned).not.toContain("CG-AbCdEf1234567890xyz");
    expect(cleaned).toContain("[REDACTED_CG_KEY]");
  });

  it("redacts x-cg-pro-api-key, x-cg-demo-api-key, api_key, and Bearer headers", () => {
    const raw =
      'x-cg-pro-api-key: secretPro999 x-cg-demo-api-key=demoKey777 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc api_key=mysecret';
    const cleaned = redactSecrets(raw);
    expect(cleaned).not.toContain("secretPro999");
    expect(cleaned).not.toContain("demoKey777");
    expect(cleaned).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(cleaned).not.toContain("mysecret");
  });

  it("strips credential query parameters while preserving benign CoinGecko parameters", () => {
    const dirty =
      "https://pro-api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN&vs_currencies=usd&x_cg_pro_api_key=CG-SecretValue123456&api_key=leak";
    const clean = sanitizeUrlForCitation(dirty);
    expect(clean).toContain("contract_addresses=JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
    expect(clean).toContain("vs_currencies=usd");
    expect(clean).not.toContain("CG-SecretValue123456");
    expect(clean).not.toContain("x_cg_pro_api_key");
    expect(clean).not.toContain("api_key");
  });
});
