import { describe, expect, it } from "vitest";
import { getOfflineFixtureSnapshot, KNOWN_MINTS } from "../src/fixtures.js";
import {
  auditTokenRisk,
  buildDevnetAttestationMemo,
  checkPoolLiquidityDepth,
  COINGECKO_ATTRIBUTION,
  compareDexVsFairPrice,
  computeDivergenceBps,
  DEFAULT_RISK_POLICY,
  estimateConstantProductImpactBps,
  loadPolicyFromEnv,
  SOLANA_MEMO_V2_PROGRAM_ID,
  verifyReportIntegrity,
  verifySwapQuote,
} from "../src/risk-engine.js";
import type { TokenMarketSnapshot } from "../src/types.js";

const FIXED_NOW = Date.parse("2026-12-05T11:00:00.000Z");

function makeEmptySnapshot(mint: string): TokenMarketSnapshot {
  return {
    mint,
    symbol: "GHOST",
    name: "Ghost Mint",
    decimals: 6,
    coingeckoCoinId: null,
    coingeckoFairPriceUsd: null,
    coingeckoMarketCapUsd: null,
    coingeckoVolume24hUsd: null,
    coingeckoPriceChange24hPct: null,
    coingeckoLastUpdatedIso: null,
    dexTopPoolPriceUsd: null,
    dexVwapPriceUsd: null,
    fdvUsd: null,
    totalReserveUsd: null,
    dexVolume24hUsd: null,
    gtScore: null,
    gtScoreDetails: null,
    mintAuthorityRevoked: null,
    freezeAuthorityRevoked: null,
    topHolderConcentrationPct: null,
    topPools: [],
    citations: [],
    origins: [],
    fetchedAtIso: new Date(FIXED_NOW).toISOString(),
    warnings: [],
  };
}

describe("Core pricing & AMM impact math", () => {
  it("computes positive, negative, and zero divergence in basis points accurately", () => {
    expect(computeDivergenceBps(100, 100)).toBe(0);
    expect(computeDivergenceBps(101.5, 100)).toBe(150);
    expect(computeDivergenceBps(96.5, 100)).toBe(-350);
    expect(computeDivergenceBps(0.0000018, 0.000001742)).toBeCloseTo(332.95, 1);
  });

  it("throws on non-positive or non-finite fair price", () => {
    expect(() => computeDivergenceBps(1, 0)).toThrow();
    expect(() => computeDivergenceBps(Number.NaN, 1)).toThrow();
  });

  it("computes constant-product AMM price impact accurately", () => {
    // Pool reserve $200k => single-side reserve $100k.
    // $50k clip => 50k / (100k + 50k) = 33.3333% = 3333.33 bps.
    expect(estimateConstantProductImpactBps(50_000, 200_000)).toBe(3333.33);
    expect(estimateConstantProductImpactBps(0, 200_000)).toBe(0);
    expect(estimateConstantProductImpactBps(5_000, 0)).toBe(10_000);
  });
});

describe("verifySwapQuote pre-trade guardrails", () => {
  it("returns ALLOW with 0 risk score for clean JUP quote inside all limits", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const report = verifySwapQuote(
      jup,
      {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: 0.1857, // ~+15.6 bps
        tradeSizeUsd: 5_000,
        quoteTimestampIso: new Date(FIXED_NOW - 10_000).toISOString(),
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("ALLOW");
    expect(report.riskScore).toBe(0);
    expect(report.riskBand).toBe("LOW");
    expect(report.triggers).toHaveLength(0);
    expect(report.passedChecks.length).toBeGreaterThanOrEqual(4);
    expect(report.citations.length).toBe(2);
    expect(report.reportHashSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(report.attribution).toBe(COINGECKO_ATTRIBUTION);
  });

  it("returns WARN with BPS_DIVERGENCE_WARNING for moderate 220 bps spread", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const report = verifySwapQuote(
      jup,
      {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: jup.coingeckoFairPriceUsd! * 1.022,
        tradeSizeUsd: 5_000,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("WARN");
    expect(report.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_WARNING");
    expect(report.absDivergenceBps).toBeCloseTo(220, 0);
  });

  it("blocks spoofed high DEX quote (+11.4%) with DENY and BPS_DIVERGENCE_BLOCKED", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const report = verifySwapQuote(
      jup,
      {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: jup.coingeckoFairPriceUsd! * 1.114,
        tradeSizeUsd: 15_000,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.riskScore).toBeGreaterThanOrEqual(70);
    expect(report.riskBand).toBe("CRITICAL");
    expect(report.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_BLOCKED");
    expect(report.divergenceBps).toBeCloseTo(1140, 0);
  });

  it("blocks suspiciously discounted bait quote (-6.5%) with DENY and BPS_DIVERGENCE_BLOCKED", () => {
    const sol = getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!;
    const report = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: sol.coingeckoFairPriceUsd! * 0.935,
        tradeSizeUsd: 10_000,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.divergenceBps).toBeCloseTo(-650, 0);
    expect(report.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_BLOCKED");
  });

  it("blocks whale trade size that overwhelms pool depth (HIGH_PRICE_IMPACT_BLOCKED)", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    // Top pool reserve ~$1.3M -> $120k is >9% reserve (~15.5% price impact)
    const report = verifySwapQuote(
      jup,
      {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: jup.coingeckoFairPriceUsd!,
        tradeSizeUsd: 120_000,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.triggers.map((t) => t.code)).toContain("HIGH_PRICE_IMPACT_BLOCKED");
    expect(report.estimatedPriceImpactBps).toBeGreaterThan(1000);
  });

  it("blocks stale quote timestamps exceeding maxQuoteAgeSeconds", () => {
    const sol = getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!;
    const report = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: sol.coingeckoFairPriceUsd!,
        tradeSizeUsd: 5_000,
        quoteTimestampIso: new Date(FIXED_NOW - 180_000).toISOString(),
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.triggers.map((t) => t.code)).toContain("STALE_QUOTE_BLOCKED");
  });

  it("blocks future-dated quote timestamps beyond 5s clock-skew tolerance while allowing <=5s skew", () => {
    const sol = getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!;
    const futureReport = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: sol.coingeckoFairPriceUsd!,
        tradeSizeUsd: 5_000,
        quoteTimestampIso: new Date(FIXED_NOW + 60_000).toISOString(),
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(futureReport.verdict).toBe("DENY");
    expect(futureReport.triggers.map((t) => t.code)).toContain("STALE_QUOTE_BLOCKED");

    const slightSkewReport = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: sol.coingeckoFairPriceUsd!,
        tradeSizeUsd: 5_000,
        quoteTimestampIso: new Date(FIXED_NOW + 3_000).toISOString(),
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(slightSkewReport.verdict).toBe("ALLOW");
  });

  it("fails closed with FAIL_CLOSED_DENY when snapshot mint does not match trade intent mint", () => {
    const sol = getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!;
    const report = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: sol.coingeckoFairPriceUsd!,
        tradeSizeUsd: 1_000,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(report.verdict).toBe("DENY");
    expect(report.triggers.map((t) => t.code)).toContain("FAIL_CLOSED_DENY");
    expect(report.referenceFairPriceSource).toBe("none");
  });

  it("verifies canonical report SHA-256 integrity and detects +$0.01 or forged ALLOW tampering", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const swapReport = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: jup.coingeckoFairPriceUsd! * 1.12, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(verifyReportIntegrity(swapReport).valid).toBe(true);

    const priceTampered = { ...swapReport, quotedPriceUsd: (swapReport.quotedPriceUsd ?? 0) + 0.01 };
    expect(verifyReportIntegrity(priceTampered).valid).toBe(false);

    const forgedAllow = { ...swapReport, verdict: "ALLOW" as const };
    expect(verifyReportIntegrity(forgedAllow).valid).toBe(false);

    const tokenAudit = auditTokenRisk(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(verifyReportIntegrity(tokenAudit).valid).toBe(true);
    expect(verifyReportIntegrity({ ...tokenAudit, riskScore: 99 }).valid).toBe(false);
  });

  it("blocks unparseable quote timestamps fail-closed", () => {
    const sol = getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!;
    const report = verifySwapQuote(
      sol,
      {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: sol.coingeckoFairPriceUsd!,
        tradeSizeUsd: 5_000,
        quoteTimestampIso: "not-a-timestamp",
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.triggers.map((t) => t.code)).toContain("STALE_QUOTE_BLOCKED");
  });

  it("blocks adversarial thin-pool rug drill on multiple overlapping risk rules", () => {
    const rug = getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!;
    const report = verifySwapQuote(
      rug,
      {
        mint: KNOWN_MINTS.RUG_DRILL,
        quotedPriceUsd: 0.00448,
        tradeSizeUsd: 4_500,
      },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    const codes = report.triggers.map((t) => t.code);
    expect(report.verdict).toBe("DENY");
    expect(report.riskScore).toBe(100);
    expect(codes).toContain("THIN_LIQUIDITY_BLOCKED");
    expect(codes).toContain("HIGH_PRICE_IMPACT_BLOCKED");
    expect(codes).toContain("BPS_DIVERGENCE_BLOCKED");
    expect(codes).toContain("WASH_VOLUME_WARNING");
    expect(codes).toContain("EXTREME_VOLATILITY_WARNING");
    expect(codes).toContain("UNVERIFIED_COINGECKO_LISTING");
    expect(codes).toContain("LOW_GT_SCORE_WARNING");
    expect(codes).toContain("AUTHORITY_RISK_WARNING");
    expect(codes).toContain("YOUNG_POOL_WARNING");
  });

  it("fails closed with FAIL_CLOSED_DENY when neither CoinGecko nor DEX pools have data", () => {
    const ghost = makeEmptySnapshot(KNOWN_MINTS.RUG_DRILL);
    const report = verifySwapQuote(
      ghost,
      { mint: KNOWN_MINTS.RUG_DRILL, quotedPriceUsd: 0.5, tradeSizeUsd: 1_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("DENY");
    expect(report.triggers.map((t) => t.code)).toContain("FAIL_CLOSED_DENY");
  });

  it("flags moderate pool liquidity ($55,000) with THIN_LIQUIDITY_WARNING without blocking small clips", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    jup.topPools = [{ ...jup.topPools[0], reserveUsd: 55_000, volume24hUsd: 80_000 }];
    jup.totalReserveUsd = 55_000;
    jup.dexVolume24hUsd = 80_000;

    const report = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: jup.coingeckoFairPriceUsd!, tradeSizeUsd: 500 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(report.verdict).toBe("WARN");
    expect(report.triggers.map((t) => t.code)).toContain("THIN_LIQUIDITY_WARNING");
  });

  it("produces deterministic SHA-256 report hashes and mutates hash when quote changes", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const r1 = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: 0.1855, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    const r2 = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: 0.1855, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    const r3 = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: 0.186, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );

    expect(r1.reportHashSha256).toBe(r2.reportHashSha256);
    expect(r1.reportHashSha256).not.toBe(r3.reportHashSha256);
  });
});

describe("auditTokenRisk, checkPoolLiquidityDepth, compareDexVsFairPrice & buildDevnetAttestationMemo", () => {
  it("audits blue-chip SOL as ALLOW and thin rug mint as DENY", () => {
    const solAudit = auditTokenRisk(getOfflineFixtureSnapshot(KNOWN_MINTS.SOL)!, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(solAudit.verdict).toBe("ALLOW");
    expect(solAudit.riskScore).toBe(0);

    const rugAudit = auditTokenRisk(
      getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!,
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(rugAudit.verdict).toBe("DENY");
    expect(rugAudit.triggers.map((t) => t.code)).toContain("THIN_LIQUIDITY_BLOCKED");
  });

  it("fails closed on auditTokenRisk when snapshot is empty", () => {
    const audit = auditTokenRisk(makeEmptySnapshot(KNOWN_MINTS.JUP), DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(audit.verdict).toBe("DENY");
    expect(audit.triggers.map((t) => t.code)).toContain("FAIL_CLOSED_DENY");
  });

  it("simulates multi-clip liquidity depth and calculates recommended max single clip", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const depth = checkPoolLiquidityDepth(jup, [1_000, 10_000, 50_000, 250_000], DEFAULT_RISK_POLICY, FIXED_NOW);

    expect(depth.poolCount).toBe(3);
    expect(depth.recommendedMaxSingleClipUsd).toBeGreaterThan(15_000);
    expect(depth.recommendedMaxSingleClipUsd).toBeLessThan(20_000);
    expect(depth.tiers[0].verdict).toBe("ALLOW");
    expect(depth.tiers[3].verdict).toBe("DENY");
    expect(depth.reportHashSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("sets recommendedMaxSingleClipUsd to 0 when pool liquidity is below hard floor", () => {
    const rug = getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!;
    const depth = checkPoolLiquidityDepth(rug, [100, 1_000], DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(depth.recommendedMaxSingleClipUsd).toBe(0);
    expect(depth.tiers.every((t) => t.verdict === "DENY")).toBe(true);
  });

  it("compares DEX pools vs CoinGecko fair price and catches dislocated pools", () => {
    const jup = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    const aligned = compareDexVsFairPrice(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(aligned.overallStatus).toBe("ALIGNED");
    expect(aligned.venues.every((v) => v.status === "ALIGNED")).toBe(true);

    // Push one pool +5% off CoinGecko fair price -> BLOCK_DISLOCATION
    jup.topPools[2].priceUsd = jup.coingeckoFairPriceUsd! * 1.05;
    const dislocated = compareDexVsFairPrice(jup, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(dislocated.overallStatus).toBe("BLOCK_DISLOCATION");
    expect(dislocated.venues[2].status).toBe("SEVERE_DISLOCATION");
  });

  it("marks compareDexVsFairPrice as UNVERIFIED_FAIR_PRICE when CoinGecko spot is missing", () => {
    const rug = getOfflineFixtureSnapshot(KNOWN_MINTS.RUG_DRILL)!;
    const cmp = compareDexVsFairPrice(rug, DEFAULT_RISK_POLICY, FIXED_NOW);
    expect(cmp.overallStatus).toBe("UNVERIFIED_FAIR_PRICE");
    expect(cmp.venues[0].status).toBe("NO_FAIR_REF");
  });

  it("builds a Solana Devnet SPL Memo v2 attestation strictly within 566 bytes", () => {
    const jup = getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!;
    const report = verifySwapQuote(
      jup,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: 0.1857, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    const memo = buildDevnetAttestationMemo(report, KNOWN_MINTS.SOL);

    expect(memo.cluster).toBe("devnet");
    expect(memo.memoProgramId).toBe(SOLANA_MEMO_V2_PROGRAM_ID);
    expect(memo.withinLimit).toBe(true);
    expect(memo.byteLength).toBeLessThanOrEqual(566);
    expect(memo.signerPubkey).toBe(KNOWN_MINTS.SOL);

    const parsed = JSON.parse(memo.memoText) as Record<string, unknown>;
    expect(parsed.app).toBe("geckoguard");
    expect(parsed.verdict).toBe("ALLOW");
    expect(parsed.sha256).toBe(report.reportHashSha256);
    expect(parsed.src).toBe("coingecko");
  });

  it("loads custom policy thresholds from environment variables and ignores invalid numbers", () => {
    const policy = loadPolicyFromEnv({
      GECKOGUARD_MAX_DIVERGENCE_BLOCK_BPS: "250",
      GECKOGUARD_MIN_LIQUIDITY_BLOCK_USD: "50000",
      GECKOGUARD_MAX_DIVERGENCE_WARN_BPS: "-10",
    });
    expect(policy.maxDivergenceBlockBps).toBe(250);
    expect(policy.minPoolLiquidityBlockUsd).toBe(50_000);
    expect(policy.maxDivergenceWarnBps).toBe(DEFAULT_RISK_POLICY.maxDivergenceWarnBps);
  });

  it("skips false-positive cross-vintage POOL_DISPERSION_WARNING when live CoinGecko spot merges with offline-fixture pools", () => {
    const mixed = structuredClone(getOfflineFixtureSnapshot(KNOWN_MINTS.JUP)!);
    // Simulate live spot (+5.5% above older fixture pool prices) while pools fell back to offline-fixture on HTTP 429
    mixed.coingeckoFairPriceUsd = Number((mixed.dexVwapPriceUsd! * 1.055).toFixed(6));
    mixed.citations = [
      {
        ...mixed.citations[0],
        origin: "live-coingecko-public",
        fieldsUsed: ["coingeckoFairPriceUsd"],
      },
      {
        ...mixed.citations[1],
        origin: "offline-fixture",
        fieldsUsed: ["topPools", "dexTopPoolPriceUsd"],
      },
    ];
    const report = verifySwapQuote(
      mixed,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: mixed.coingeckoFairPriceUsd, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(report.triggers.map((t) => t.code)).not.toContain("POOL_DISPERSION_WARNING");
    expect(report.verdict).toBe("ALLOW");

    // When BOTH spot and pools are live with a real 5.5% dislocation, POOL_DISPERSION_WARNING MUST still fire
    const bothLive = structuredClone(mixed);
    bothLive.citations[1].origin = "live-geckoterminal";
    const dislocatedReport = verifySwapQuote(
      bothLive,
      { mint: KNOWN_MINTS.JUP, quotedPriceUsd: bothLive.coingeckoFairPriceUsd!, tradeSizeUsd: 5_000 },
      DEFAULT_RISK_POLICY,
      FIXED_NOW,
    );
    expect(dislocatedReport.triggers.map((t) => t.code)).toContain("POOL_DISPERSION_WARNING");
    expect(dislocatedReport.verdict).toBe("WARN");
  });
});
