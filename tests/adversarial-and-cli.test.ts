import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CONSOLE_PRESETS, getOfflineFixtureSnapshot, KNOWN_MINTS } from "../src/fixtures.js";
import {
  auditTokenRisk,
  buildDevnetAttestationMemo,
  checkPoolLiquidityDepth,
  compareDexVsFairPrice,
  DEFAULT_RISK_POLICY,
  verifySwapQuote,
} from "../src/risk-engine.js";
import { isValidSolanaAddress } from "../src/validation.js";

const execFileAsync = promisify(execFile);
const FIXED_NOW = Date.parse("2026-12-05T11:00:00.000Z");

describe("Adversarial boundary & attack-vector tests", () => {
  it("flags buy/sell orderflow skew (>5:1) with WASH_VOLUME_WARNING even when turnover is moderate", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.topPools[0].buys24h = 900;
    jup.topPools[0].sells24h = 40;
    const report = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.verdict).toBe("WARN");
    expect(report.triggers.map((t) => t.code)).toContain("WASH_VOLUME_WARNING");
  });

  it("flags extreme 24h downside crash (-48%) with EXTREME_VOLATILITY_WARNING", () => {
    const bonk = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.BONK)!);
    bonk.coingeckoPriceChange24hPct = -48.5;
    const report = auditTokenRisk(bonk, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.verdict).toBe("WARN");
    expect(report.triggers.map((t) => t.code)).toContain("EXTREME_VOLATILITY_WARNING");
  });

  it("flags DEX VWAP vs CoinGecko spot dislocation with POOL_DISPERSION_WARNING", () => {
    const wif = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.WIF)!);
    wif.dexVwapPriceUsd = wif.coingeckoFairPriceUsd! * 1.028; // +280 bps
    const report = auditTokenRisk(wif, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.triggers.map((t) => t.code)).toContain("POOL_DISPERSION_WARNING");
  });

  it("flags newly created pool (<24h old) with YOUNG_POOL_WARNING", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.topPools[0].poolCreatedAtIso = new Date(FIXED_NOW - 3 * 3_600_000).toISOString();
    const report = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.triggers.map((t) => t.code)).toContain("YOUNG_POOL_WARNING");
  });

  it("flags active mint authority with AUTHORITY_RISK_WARNING", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.mintAuthorityRevoked = false;
    const report = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.triggers.map((t) => t.code)).toContain("AUTHORITY_RISK_WARNING");
  });

  it("flags low GeckoTerminal score (<50) with LOW_GT_SCORE_WARNING", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.gtScore = 34.2;
    const report = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(report.triggers.map((t) => t.code)).toContain("LOW_GT_SCORE_WARNING");
  });

  it("triggers HIGH_PRICE_IMPACT_WARNING for mid-size clip between 2% and 5% of pool reserve", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    // Top pool ~$1,306,580 => $35,000 is ~2.68% reserve (~508 bps impact -> WARN/BLOCK boundary; test $28,000 => ~2.14% reserve, ~411 bps)
    const report = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: jup.coingeckoFairPriceUsd!, tradeSizeUsd: 28_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(report.verdict).toBe("WARN");
    expect(report.triggers.map((t) => t.code)).toContain("HIGH_PRICE_IMPACT_WARNING");
  });

  it("caps composite riskScore cleanly at 100 even when 8+ rules trigger simultaneously", () => {
    const rug = getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!;
    const report = verifySwapQuote(
      rug,
      {
        mint: KNOWN_MINTS.RUG_DRILL,
        quotedPriceUsd: 0.01,
        tradeSizeUsd: 50_000,
        quoteTimestampIso: new Date(FIXED_NOW - 500_000).toISOString(),
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(report.riskScore).toBe(100);
    expect(report.riskBand).toBe("CRITICAL");
    expect(report.verdict).toBe("DENY");
  });

  it("validates every curated console preset mint and deterministic fixture integrity", () => {
    for (const preset of CONSOLE_PRESETS) {
      expect(isValidSolanaAddress(preset.mint)).toBe(true);
      const snap = getOfflineFixtureSnapshot(preset.mint);
      expect(snap).not.toBeNull();
      expect(snap!.citations.length).toBeGreaterThan(0);
      expect(snap!.topPools.length).toBeGreaterThan(0);
    }
  });

  it("keeps Devnet Memo attestation under 566 bytes even with long symbols and critical DENY reports", () => {
    const rug = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!);
    rug.symbol = "SUPERLONGTOKENNAME1234567890";
    const audit = auditTokenRisk(rug, DEFAULT_RISK_POLICY, FIXED_NOW);
    const memo = buildDevnetAttestationMemo(audit);
    expect(memo.withinLimit).toBe(true);
    expect(memo.byteLength).toBeLessThan(350);
    expect(JSON.parse(memo.memoText).sym.length).toBeLessThanOrEqual(12);
  });

  it("strips ASCII control characters from token symbols in Devnet Memo payloads", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.symbol = "JUP\r\n\tBAD";
    const audit = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    const memo = buildDevnetAttestationMemo(audit);
    expect(memo.memoText).not.toMatch(/[\x00-\x1f\x7f]/);
    expect(memo.withinLimit).toBe(true);
  });

  it("rejects invalid signerPubkey in buildDevnetAttestationMemo", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const audit = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(() => buildDevnetAttestationMemo(audit, "bad-signer")).toThrow(/Invalid signerPubkey/);
  });

  it("rejects non-positive trade sizes in checkPoolLiquidityDepth", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    expect(() => checkPoolLiquidityDepth(jup, [1000, -50], DEFAULT_RISK_POLICY, FIXED_NOW)).toThrow();
  });

  it("detects WARN_DISPERSION in compareDexVsFairPrice when a pool sits 200 bps off CoinGecko spot", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.topPools[1].priceUsd = jup.coingeckoFairPriceUsd! * 1.02;
    const cmp = compareDexVsFairPrice(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(cmp.overallStatus).toBe("WARN_DISPERSION");
    expect(cmp.venues[1].status).toBe("DISLOCATED");
  });
});

describe("CLI end-to-end execution (compiled dist/cli.js)", () => {
  it("runs `audit JUP --offline --json` with exit code 0 and valid ALLOW report", async () => {
    const { stdout } = await execFileAsync("node", ["dist/cli.js", "audit", "JUP", "--offline", "--json"]);
    const parsed = JSON.parse(stdout) as { verdict: string; symbol: string; reportHashSha256: string };
    expect(parsed.verdict).toBe("ALLOW");
    expect(parsed.symbol).toBe("JUP");
    expect(parsed.reportHashSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("runs `verify-swap` on spoofed JUP quote and exits with code 2 (DENY)", async () => {
    let exitCode = 0;
    let stdout = "";
    try {
      const res = await execFileAsync("node", [
        "dist/cli.js",
        "verify-swap",
        "--mint",
        "JUP",
        "--quoted-price",
        "0.22",
        "--trade-size",
        "10000",
        "--offline",
        "--json",
      ]);
      stdout = res.stdout;
    } catch (err) {
      const e = err as { code?: number; stdout?: string };
      exitCode = e.code ?? 1;
      stdout = e.stdout ?? "";
    }
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout) as { verdict: string; triggers: Array<{ code: string }> };
    expect(parsed.verdict).toBe("DENY");
    expect(parsed.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_BLOCKED");
  });

  it("runs `memo SOL --offline` and outputs valid Devnet SPL Memo v2 JSON", async () => {
    const { stdout } = await execFileAsync("node", ["dist/cli.js", "memo", "SOL", "--offline"]);
    const parsed = JSON.parse(stdout) as { cluster: string; withinLimit: boolean; memoProgramId: string };
    expect(parsed.cluster).toBe("devnet");
    expect(parsed.withinLimit).toBe(true);
    expect(parsed.memoProgramId).toBe("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  });
});
