import { hashCanonicalJson } from "./hash.js";
import type {
  DevnetAttestationMemo,
  FairPriceComparisonReport,
  LiquidityDepthReport,
  LiquidityTierSimulation,
  PoolSnapshot,
  RiskAuditReport,
  RiskPolicyConfig,
  RuleTrigger,
  SwapQuoteInput,
  TokenMarketSnapshot,
  VenuePriceComparison,
  Verdict,
} from "./types.js";
import { assertPositiveFiniteNumber, assertValidSolanaAddress } from "./validation.js";

export const COINGECKO_ATTRIBUTION = "Data provided by CoinGecko (https://www.coingecko.com/)";
export const SOLANA_MEMO_V2_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as const;

export const DEFAULT_RISK_POLICY: RiskPolicyConfig = {
  maxDivergenceWarnBps: 150,
  maxDivergenceBlockBps: 350,
  minPoolLiquidityWarnUsd: 100_000,
  minPoolLiquidityBlockUsd: 25_000,
  maxTradeToReserveWarnRatio: 0.02,
  maxTradeToReserveBlockRatio: 0.05,
  maxPriceImpactWarnBps: 250,
  maxPriceImpactBlockBps: 600,
  maxVolatility24hWarnPct: 35,
  maxWashVolumeToLiquidityWarnRatio: 18,
  maxBuySellImbalanceWarnRatio: 5,
  minGtScoreWarn: 50,
  minPoolAgeHoursWarn: 24,
  maxQuoteAgeSeconds: 90,
  failClosedOnMissingPrice: true,
};

export function loadPolicyFromEnv(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  overrides: Partial<RiskPolicyConfig> = {},
): RiskPolicyConfig {
  const num = (key: string, fallback: number): number => {
    const raw = env[key];
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    ...DEFAULT_RISK_POLICY,
    maxDivergenceWarnBps: num("GECKOGUARD_MAX_DIVERGENCE_WARN_BPS", DEFAULT_RISK_POLICY.maxDivergenceWarnBps),
    maxDivergenceBlockBps: num("GECKOGUARD_MAX_DIVERGENCE_BLOCK_BPS", DEFAULT_RISK_POLICY.maxDivergenceBlockBps),
    minPoolLiquidityWarnUsd: num("GECKOGUARD_MIN_LIQUIDITY_WARN_USD", DEFAULT_RISK_POLICY.minPoolLiquidityWarnUsd),
    minPoolLiquidityBlockUsd: num("GECKOGUARD_MIN_LIQUIDITY_BLOCK_USD", DEFAULT_RISK_POLICY.minPoolLiquidityBlockUsd),
    maxTradeToReserveWarnRatio: num(
      "GECKOGUARD_MAX_TRADE_RESERVE_WARN_RATIO",
      DEFAULT_RISK_POLICY.maxTradeToReserveWarnRatio,
    ),
    maxTradeToReserveBlockRatio: num(
      "GECKOGUARD_MAX_TRADE_RESERVE_BLOCK_RATIO",
      DEFAULT_RISK_POLICY.maxTradeToReserveBlockRatio,
    ),
    ...overrides,
  };
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function computeDivergenceBps(quotedPriceUsd: number, fairPriceUsd: number): number {
  if (!Number.isFinite(quotedPriceUsd) || !Number.isFinite(fairPriceUsd) || fairPriceUsd <= 0) {
    throw new Error("Both quotedPriceUsd and fairPriceUsd must be finite positive numbers.");
  }
  return round2(((quotedPriceUsd - fairPriceUsd) / fairPriceUsd) * 10_000);
}

/**
 * Constant-product AMM price impact estimate in basis points.
 * Assumes balanced pool where single-side reserve is reserveUsd / 2.
 */
export function estimateConstantProductImpactBps(tradeSizeUsd: number, poolReserveUsd: number): number {
  if (!Number.isFinite(tradeSizeUsd) || tradeSizeUsd <= 0) {
    return 0;
  }
  if (!Number.isFinite(poolReserveUsd) || poolReserveUsd <= 0) {
    return 10_000;
  }
  const singleSideReserve = poolReserveUsd / 2;
  const impact = tradeSizeUsd / (singleSideReserve + tradeSizeUsd);
  return round2(impact * 10_000);
}

function selectTopPool(pools: PoolSnapshot[]): PoolSnapshot | null {
  if (pools.length === 0) return null;
  return pools.reduce((best, candidate) =>
    candidate.reserveUsd > best.reserveUsd ? candidate : best,
  );
}

function getCitationIds(snapshot: TokenMarketSnapshot, providerFilter?: "spot" | "onchain"): string[] {
  if (!providerFilter) {
    return snapshot.citations.map((c) => c.id);
  }
  const matched = snapshot.citations.filter((c) =>
    providerFilter === "spot"
      ? c.fieldsUsed.includes("coingeckoFairPriceUsd")
      : c.fieldsUsed.includes("topPools") || c.fieldsUsed.includes("gtScore"),
  );
  return matched.length > 0 ? matched.map((c) => c.id) : snapshot.citations.map((c) => c.id);
}

function classifyRiskBand(score: number): "LOW" | "ELEVATED" | "HIGH" | "CRITICAL" {
  if (score >= 70) return "CRITICAL";
  if (score >= 45) return "HIGH";
  if (score >= 20) return "ELEVATED";
  return "LOW";
}

function computeVerdict(triggers: RuleTrigger[]): Verdict {
  if (triggers.some((t) => t.severity === "BLOCK")) {
    return "DENY";
  }
  if (triggers.some((t) => t.severity === "WARN")) {
    return "WARN";
  }
  return "ALLOW";
}

function evaluateSharedMarketChecks(
  snapshot: TokenMarketSnapshot,
  policy: RiskPolicyConfig,
  nowMs: number,
  triggers: RuleTrigger[],
  passedChecks: string[],
): {
  topPool: PoolSnapshot | null;
  topPoolReserveUsd: number | null;
  totalReserveUsd: number | null;
  volumeToLiquidityRatio: number | null;
} {
  const onchainCites = getCitationIds(snapshot, "onchain");
  const spotCites = getCitationIds(snapshot, "spot");

  const topPool = selectTopPool(snapshot.topPools);
  const topPoolReserveUsd = topPool ? round2(topPool.reserveUsd) : null;
  const totalReserveUsd =
    snapshot.totalReserveUsd !== null
      ? round2(snapshot.totalReserveUsd)
      : topPoolReserveUsd;

  // 1. CoinGecko verification status
  if (snapshot.coingeckoFairPriceUsd === null) {
    triggers.push({
      code: "UNVERIFIED_COINGECKO_LISTING",
      severity: "WARN",
      title: "Unindexed on CoinGecko Spot Catalog",
      detail:
        "No verified CoinGecko spot price exists for this mint. Guardrail falls back to onchain DEX VWAP with elevated caution.",
      observedValue: "Not listed",
      thresholdValue: "Indexed on CoinGecko spot",
      scoreImpact: 20,
      citationIds: onchainCites,
    });
  } else {
    passedChecks.push("Verified CoinGecko spot fair-price feed available.");
  }

  // 2. Pool Liquidity floor
  const effectiveReserve = topPoolReserveUsd ?? totalReserveUsd ?? 0;
  if (effectiveReserve <= 0) {
    triggers.push({
      code: "FAIL_CLOSED_DENY",
      severity: "BLOCK",
      title: "Zero Verified Solana DEX Liquidity",
      detail:
        "No active Solana DEX pool reserves were found for this mint. Fail-closed policy blocks execution.",
      observedValue: "$0",
      thresholdValue: `>= $${policy.minPoolLiquidityBlockUsd.toLocaleString("en-US")}`,
      scoreImpact: 55,
      citationIds: onchainCites,
    });
  } else if (effectiveReserve < policy.minPoolLiquidityBlockUsd) {
    triggers.push({
      code: "THIN_LIQUIDITY_BLOCKED",
      severity: "BLOCK",
      title: "Thin Pool Liquidity Below Hard Floor",
      detail:
        "Primary Solana pool reserve is below the minimum execution threshold, creating severe rug and sandwich risk.",
      observedValue: `$${Math.round(effectiveReserve).toLocaleString("en-US")}`,
      thresholdValue: `>= $${policy.minPoolLiquidityBlockUsd.toLocaleString("en-US")}`,
      scoreImpact: 45,
      citationIds: onchainCites,
    });
  } else if (effectiveReserve < policy.minPoolLiquidityWarnUsd) {
    triggers.push({
      code: "THIN_LIQUIDITY_WARNING",
      severity: "WARN",
      title: "Moderate Pool Liquidity",
      detail:
        "Primary pool reserve is below the institutional comfort threshold. Keep clip sizes small and enforce tight slippage.",
      observedValue: `$${Math.round(effectiveReserve).toLocaleString("en-US")}`,
      thresholdValue: `>= $${policy.minPoolLiquidityWarnUsd.toLocaleString("en-US")}`,
      scoreImpact: 18,
      citationIds: onchainCites,
    });
  } else {
    passedChecks.push(
      `Primary pool liquidity ($${Math.round(effectiveReserve).toLocaleString("en-US")}) exceeds policy floor.`,
    );
  }

  // 3. Wash-volume & buy/sell skew detection
  const vol24 = snapshot.dexVolume24hUsd ?? topPool?.volume24hUsd ?? null;
  const reserveDenom = totalReserveUsd && totalReserveUsd > 0 ? totalReserveUsd : effectiveReserve;
  const volumeToLiquidityRatio =
    vol24 !== null && reserveDenom > 0 ? round2(vol24 / reserveDenom) : null;

  const buys = topPool?.buys24h ?? null;
  const sells = topPool?.sells24h ?? null;
  const uniqueTraders = topPool?.uniqueTraders24h ?? null;
  const buySellRatio =
    buys !== null && sells !== null && sells > 0
      ? round2(Math.max(buys / sells, sells / buys))
      : null;

  const washTurnoverTriggered =
    volumeToLiquidityRatio !== null &&
    volumeToLiquidityRatio > policy.maxWashVolumeToLiquidityWarnRatio &&
    (uniqueTraders === null || uniqueTraders < 150 || effectiveReserve < 500_000);
  const imbalanceTriggered =
    buySellRatio !== null &&
    buySellRatio > policy.maxBuySellImbalanceWarnRatio &&
    (buys ?? 0) + (sells ?? 0) >= 50;

  if (washTurnoverTriggered || imbalanceTriggered) {
    const reasons: string[] = [];
    if (washTurnoverTriggered && volumeToLiquidityRatio !== null) {
      reasons.push(`24h volume/liquidity ratio is ${volumeToLiquidityRatio}x`);
    }
    if (imbalanceTriggered && buySellRatio !== null) {
      reasons.push(`buy/sell transaction skew is ${buySellRatio}:1`);
    }
    if (uniqueTraders !== null && uniqueTraders < 100) {
      reasons.push(`only ${uniqueTraders} unique traders in 24h`);
    }
    triggers.push({
      code: "WASH_VOLUME_WARNING",
      severity: "WARN",
      title: "Wash-Volume or Orderflow Skew Anomaly",
      detail: `Abnormal DEX turnover detected (${reasons.join("; ")}). Verify organic demand before routing.`,
      observedValue:
        volumeToLiquidityRatio !== null ? `${volumeToLiquidityRatio}x vol/liq` : `${buySellRatio}:1 skew`,
      thresholdValue: `<= ${policy.maxWashVolumeToLiquidityWarnRatio}x vol/liq & <= ${policy.maxBuySellImbalanceWarnRatio}:1 skew`,
      scoreImpact: 20,
      citationIds: onchainCites,
    });
  } else {
    passedChecks.push("24h volume-to-liquidity ratio and buy/sell orderflow appear balanced.");
  }

  // 4. 24h Volatility check
  const change24h = snapshot.coingeckoPriceChange24hPct ?? topPool?.priceChange24hPct ?? null;
  if (change24h !== null && Math.abs(change24h) > policy.maxVolatility24hWarnPct) {
    triggers.push({
      code: "EXTREME_VOLATILITY_WARNING",
      severity: "WARN",
      title: "Extreme 24h Price Volatility",
      detail: "Token moved sharply over the last 24 hours; AMM quotes may drift rapidly between quote and settlement.",
      observedValue: `${change24h > 0 ? "+" : ""}${round2(change24h)}%`,
      thresholdValue: `|change| <= ${policy.maxVolatility24hWarnPct}%`,
      scoreImpact: 14,
      citationIds: spotCites.length > 0 ? spotCites : onchainCites,
    });
  } else if (change24h !== null) {
    passedChecks.push(`24h volatility (${round2(change24h)}%) is within guardrail bounds.`);
  }

  // 5. Pool age check (brand-new pool rug warning)
  if (topPool?.poolCreatedAtIso) {
    const createdMs = Date.parse(topPool.poolCreatedAtIso);
    if (Number.isFinite(createdMs)) {
      const ageHours = (nowMs - createdMs) / 3_600_000;
      if (ageHours >= 0 && ageHours < policy.minPoolAgeHoursWarn) {
        triggers.push({
          code: "YOUNG_POOL_WARNING",
          severity: "WARN",
          title: "Newly Created Primary Pool",
          detail: "Primary DEX liquidity pool is less than 24 hours old and lacks historical liquidity resilience.",
          observedValue: `${round2(ageHours)} hours`,
          thresholdValue: `>= ${policy.minPoolAgeHoursWarn} hours`,
          scoreImpact: 15,
          citationIds: onchainCites,
        });
      }
    }
  }

  // 6. GeckoTerminal score & SPL token authorities
  if (snapshot.gtScore !== null && snapshot.gtScore < policy.minGtScoreWarn) {
    triggers.push({
      code: "LOW_GT_SCORE_WARNING",
      severity: "WARN",
      title: "Low Onchain Trust Score (GT Score)",
      detail: "GeckoTerminal onchain composite trust score is below the minimum threshold.",
      observedValue: `${round2(snapshot.gtScore)} / 100`,
      thresholdValue: `>= ${policy.minGtScoreWarn} / 100`,
      scoreImpact: 16,
      citationIds: onchainCites,
    });
  }

  if (snapshot.mintAuthorityRevoked === false || snapshot.freezeAuthorityRevoked === false) {
    const active: string[] = [];
    if (snapshot.mintAuthorityRevoked === false) active.push("mint authority active");
    if (snapshot.freezeAuthorityRevoked === false) active.push("freeze authority active");
    triggers.push({
      code: "AUTHORITY_RISK_WARNING",
      severity: "WARN",
      title: "Mutable SPL Token Authority Detected",
      detail: `Token retains privileged onchain controls (${active.join(", ")}), exposing holders to dilution or transfer freezes.`,
      observedValue: active.join(", "),
      thresholdValue: "Mint & freeze authorities revoked",
      scoreImpact: 18,
      citationIds: onchainCites,
    });
  }

  // 7. Cross-venue DEX vs CoinGecko fair price dispersion
  // Guard against false-positive cross-vintage dispersion when live CoinGecko spot
  // is paired with an older offline-fixture pool liquidity fallback during a public 429.
  const spotIsLive = snapshot.citations.some(
    (c) => c.fieldsUsed.includes("coingeckoFairPriceUsd") && c.origin !== "offline-fixture",
  );
  const poolsAreFallback = snapshot.citations.some(
    (c) => c.fieldsUsed.includes("topPools") && c.origin === "offline-fixture",
  );
  const mixedSpotAndFallbackPools = spotIsLive && poolsAreFallback;

  if (snapshot.coingeckoFairPriceUsd !== null && snapshot.dexVwapPriceUsd !== null) {
    if (mixedSpotAndFallbackPools) {
      passedChecks.push(
        "Cross-venue DEX-vs-CoinGecko dispersion skipped: live CoinGecko spot paired with fallback pool liquidity snapshot.",
      );
    } else {
      const vwapSpread = Math.abs(
        computeDivergenceBps(snapshot.dexVwapPriceUsd, snapshot.coingeckoFairPriceUsd),
      );
      if (vwapSpread > policy.maxDivergenceWarnBps) {
        triggers.push({
          code: "POOL_DISPERSION_WARNING",
          severity: "WARN",
          title: "DEX VWAP Diverges From CoinGecko Fair Price",
          detail:
            "Aggregate Solana DEX pool VWAP is trading away from CoinGecko global spot price, signaling stale liquidity or venue dislocation.",
          observedValue: `${vwapSpread} bps`,
          thresholdValue: `<= ${policy.maxDivergenceWarnBps} bps`,
          scoreImpact: 15,
          citationIds: [...spotCites, ...onchainCites],
        });
      }
    }
  }

  return { topPool, topPoolReserveUsd, totalReserveUsd, volumeToLiquidityRatio };
}

export const MAX_FUTURE_QUOTE_SKEW_SECONDS = 5;

/**
 * Tool 1: Verify a proposed Solana swap quote against CoinGecko fair price and live pool depth.
 */
export function verifySwapQuote(
  snapshot: TokenMarketSnapshot,
  input: SwapQuoteInput,
  policy: RiskPolicyConfig = DEFAULT_RISK_POLICY,
  nowMs: number = Date.now(),
): RiskAuditReport {
  const mint = assertValidSolanaAddress(input.mint);
  const quotedPriceUsd = assertPositiveFiniteNumber(input.quotedPriceUsd, "quotedPriceUsd");
  const tradeSizeUsd = assertPositiveFiniteNumber(input.tradeSizeUsd, "tradeSizeUsd");

  const triggers: RuleTrigger[] = [];
  const passedChecks: string[] = [];

  const evaluatedAtIso = new Date(nowMs).toISOString();
  const mintMismatch = snapshot.mint !== mint;

  if (mintMismatch) {
    triggers.push({
      code: "FAIL_CLOSED_DENY",
      severity: "BLOCK",
      title: "Snapshot Mint Mismatch (Fail-Closed)",
      detail: `Market snapshot mint (${snapshot.mint}) does not match requested trade mint (${mint}). Guardrail refuses cross-mint price substitution.`,
      observedValue: snapshot.mint,
      thresholdValue: mint,
      scoreImpact: 65,
      citationIds: [],
    });
  }

  const referenceFairPriceUsd = mintMismatch
    ? null
    : snapshot.coingeckoFairPriceUsd ?? snapshot.dexVwapPriceUsd ?? null;
  const referenceFairPriceSource: "coingecko-spot" | "dex-vwap" | "none" = mintMismatch
    ? "none"
    : snapshot.coingeckoFairPriceUsd !== null
      ? "coingecko-spot"
      : snapshot.dexVwapPriceUsd !== null
        ? "dex-vwap"
        : "none";

  // Quote staleness & future-clock-skew check
  if (input.quoteTimestampIso) {
    const quoteMs = Date.parse(input.quoteTimestampIso);
    if (!Number.isFinite(quoteMs)) {
      triggers.push({
        code: "STALE_QUOTE_BLOCKED",
        severity: "BLOCK",
        title: "Unparseable Quote Timestamp",
        detail: "Swap quote timestamp could not be verified; fail-closed policy blocks execution.",
        observedValue: input.quoteTimestampIso,
        thresholdValue: `Valid ISO timestamp <= ${policy.maxQuoteAgeSeconds}s old`,
        scoreImpact: 40,
        citationIds: [],
      });
    } else {
      const ageSeconds = (nowMs - quoteMs) / 1000;
      if (ageSeconds > policy.maxQuoteAgeSeconds) {
        triggers.push({
          code: "STALE_QUOTE_BLOCKED",
          severity: "BLOCK",
          title: "Stale DEX Swap Quote Rejected",
          detail: "Proposed quote exceeded maximum allowed freshness window and risks stale-oracle execution.",
          observedValue: `${round2(ageSeconds)}s old`,
          thresholdValue: `<= ${policy.maxQuoteAgeSeconds}s`,
          scoreImpact: 40,
          citationIds: [],
        });
      } else if (ageSeconds < -MAX_FUTURE_QUOTE_SKEW_SECONDS) {
        triggers.push({
          code: "STALE_QUOTE_BLOCKED",
          severity: "BLOCK",
          title: "Future-Dated Swap Quote Rejected",
          detail: "Proposed quote timestamp is ahead of current UTC time beyond clock-skew tolerance; fail-closed policy blocks execution.",
          observedValue: `${round2(Math.abs(ageSeconds))}s in future`,
          thresholdValue: `<= ${MAX_FUTURE_QUOTE_SKEW_SECONDS}s future skew`,
          scoreImpact: 40,
          citationIds: [],
        });
      } else {
        passedChecks.push(`Quote freshness (${Math.max(0, round2(ageSeconds))}s) within ${policy.maxQuoteAgeSeconds}s limit.`);
      }
    }
  }

  // Fail-closed if no reference fair price exists
  let divergenceBps: number | null = null;
  let absDivergenceBps: number | null = null;
  const priceCites = getCitationIds(snapshot, referenceFairPriceSource === "coingecko-spot" ? "spot" : "onchain");

  if (referenceFairPriceUsd === null) {
    if (policy.failClosedOnMissingPrice && !mintMismatch) {
      triggers.push({
        code: "FAIL_CLOSED_DENY",
        severity: "BLOCK",
        title: "Missing Reference Fair Price (Fail-Closed)",
        detail:
          "Neither CoinGecko spot nor Solana DEX pools returned a valid price for this mint. Agent trades must fail closed.",
        observedValue: "No price data",
        thresholdValue: "Valid CoinGecko or DEX reference price",
        scoreImpact: 60,
        citationIds: priceCites,
      });
    }
  } else {
    divergenceBps = computeDivergenceBps(quotedPriceUsd, referenceFairPriceUsd);
    absDivergenceBps = round2(Math.abs(divergenceBps));

    if (absDivergenceBps > policy.maxDivergenceBlockBps) {
      triggers.push({
        code: "BPS_DIVERGENCE_BLOCKED",
        severity: "BLOCK",
        title: "Swap Quote Diverges Beyond Hard Limit",
        detail: `Proposed execution price ($${quotedPriceUsd}) diverges ${divergenceBps > 0 ? "+" : ""}${divergenceBps} bps from ${
          referenceFairPriceSource === "coingecko-spot" ? "CoinGecko fair price" : "DEX VWAP"
        } ($${referenceFairPriceUsd}). Likely stale router quote, low-liquidity bait, or oracle manipulation.`,
        observedValue: `${divergenceBps > 0 ? "+" : ""}${divergenceBps} bps`,
        thresholdValue: `|divergence| <= ${policy.maxDivergenceBlockBps} bps`,
        scoreImpact: 50,
        citationIds: priceCites,
      });
    } else if (absDivergenceBps > policy.maxDivergenceWarnBps) {
      triggers.push({
        code: "BPS_DIVERGENCE_WARNING",
        severity: "WARN",
        title: "Elevated Quote Spread vs Fair Price",
        detail: `Proposed execution price diverges ${divergenceBps > 0 ? "+" : ""}${divergenceBps} bps from reference fair price. Re-quote across deeper Solana venues.`,
        observedValue: `${divergenceBps > 0 ? "+" : ""}${divergenceBps} bps`,
        thresholdValue: `|divergence| <= ${policy.maxDivergenceWarnBps} bps`,
        scoreImpact: 22,
        citationIds: priceCites,
      });
    } else {
      passedChecks.push(
        `Quoted price aligns within ${absDivergenceBps} bps of ${
          referenceFairPriceSource === "coingecko-spot" ? "CoinGecko fair price" : "DEX VWAP"
        }.`,
      );
    }
  }

  const shared = mintMismatch
    ? {
        topPool: null,
        topPoolReserveUsd: null,
        totalReserveUsd: null,
        volumeToLiquidityRatio: null,
      }
    : evaluateSharedMarketChecks(snapshot, policy, nowMs, triggers, passedChecks);

  // Trade size vs top pool liquidity & constant-product price impact
  const bestReserve = shared.topPoolReserveUsd ?? shared.totalReserveUsd ?? 0;
  const estimatedPriceImpactBps = estimateConstantProductImpactBps(tradeSizeUsd, bestReserve);
  const tradeToReserveRatio = bestReserve > 0 ? tradeSizeUsd / bestReserve : 1;
  const onchainCites = getCitationIds(snapshot, "onchain");

  if (bestReserve > 0) {
    if (
      tradeToReserveRatio > policy.maxTradeToReserveBlockRatio ||
      estimatedPriceImpactBps > policy.maxPriceImpactBlockBps
    ) {
      triggers.push({
        code: "HIGH_PRICE_IMPACT_BLOCKED",
        severity: "BLOCK",
        title: "Trade Size Overwhelms Pool Depth",
        detail: `A $${tradeSizeUsd.toLocaleString("en-US")} swap equals ${round2(
          tradeToReserveRatio * 100,
        )}% of primary pool reserves (~${estimatedPriceImpactBps} bps constant-product impact). Split via TWAP or reject.`,
        observedValue: `${round2(tradeToReserveRatio * 100)}% reserve (${estimatedPriceImpactBps} bps impact)`,
        thresholdValue: `<= ${round2(policy.maxTradeToReserveBlockRatio * 100)}% reserve & <= ${policy.maxPriceImpactBlockBps} bps`,
        scoreImpact: 42,
        citationIds: onchainCites,
      });
    } else if (
      tradeToReserveRatio > policy.maxTradeToReserveWarnRatio ||
      estimatedPriceImpactBps > policy.maxPriceImpactWarnBps
    ) {
      triggers.push({
        code: "HIGH_PRICE_IMPACT_WARNING",
        severity: "WARN",
        title: "Noticeable Slippage Impact for Clip Size",
        detail: `Swap notional consumes ${round2(
          tradeToReserveRatio * 100,
        )}% of top pool reserves (~${estimatedPriceImpactBps} bps estimated impact).`,
        observedValue: `${round2(tradeToReserveRatio * 100)}% reserve (${estimatedPriceImpactBps} bps impact)`,
        thresholdValue: `<= ${round2(policy.maxTradeToReserveWarnRatio * 100)}% reserve & <= ${policy.maxPriceImpactWarnBps} bps`,
        scoreImpact: 18,
        citationIds: onchainCites,
      });
    } else {
      passedChecks.push(
        `Clip size ($${tradeSizeUsd.toLocaleString("en-US")}) incurs low estimated price impact (${estimatedPriceImpactBps} bps).`,
      );
    }
  }

  const verdict = computeVerdict(triggers);
  const rawScore = triggers.reduce((sum, t) => sum + t.scoreImpact, 0);
  const riskScore = Math.min(100, verdict === "DENY" ? Math.max(70, rawScore) : rawScore);

  const coreDigestPayload = {
    schemaVersion: "geckoguard.v1",
    mode: "swap-verification",
    mint,
    verdict,
    riskScore,
    quotedPriceUsd,
    tradeSizeUsd,
    referenceFairPriceUsd,
    divergenceBps,
    estimatedPriceImpactBps,
    triggerCodes: triggers.map((t) => t.code),
    citationHashes: snapshot.citations.map((c) => c.payloadSha256),
    evaluatedAtIso,
  };

  return {
    schemaVersion: "geckoguard.v1",
    mode: "swap-verification",
    mint,
    symbol: snapshot.symbol,
    name: snapshot.name,
    verdict,
    riskScore,
    riskBand: classifyRiskBand(riskScore),
    referenceFairPriceUsd,
    referenceFairPriceSource,
    quotedPriceUsd,
    tradeSizeUsd,
    divergenceBps,
    absDivergenceBps,
    estimatedPriceImpactBps,
    topPoolReserveUsd: shared.topPoolReserveUsd,
    totalReserveUsd: shared.totalReserveUsd,
    volumeToLiquidityRatio: shared.volumeToLiquidityRatio,
    triggers,
    passedChecks,
    policy,
    snapshot,
    citations: snapshot.citations,
    reportHashSha256: hashCanonicalJson(coreDigestPayload),
    evaluatedAtIso,
    attribution: COINGECKO_ATTRIBUTION,
  };
}

/**
 * Tool 2: Token due-diligence risk audit independent of a specific swap quote.
 */
export function auditTokenRisk(
  snapshot: TokenMarketSnapshot,
  policy: RiskPolicyConfig = DEFAULT_RISK_POLICY,
  nowMs: number = Date.now(),
): RiskAuditReport {
  const mint = assertValidSolanaAddress(snapshot.mint);
  const triggers: RuleTrigger[] = [];
  const passedChecks: string[] = [];
  const evaluatedAtIso = new Date(nowMs).toISOString();

  const referenceFairPriceUsd = snapshot.coingeckoFairPriceUsd ?? snapshot.dexVwapPriceUsd ?? null;
  const referenceFairPriceSource: "coingecko-spot" | "dex-vwap" | "none" =
    snapshot.coingeckoFairPriceUsd !== null
      ? "coingecko-spot"
      : snapshot.dexVwapPriceUsd !== null
        ? "dex-vwap"
        : "none";

  if (referenceFairPriceUsd === null && policy.failClosedOnMissingPrice) {
    triggers.push({
      code: "FAIL_CLOSED_DENY",
      severity: "BLOCK",
      title: "Unpriceable Token Mint (Fail-Closed)",
      detail: "No CoinGecko or Solana DEX pricing data exists for this address. Treat as unverified/high-risk.",
      observedValue: "No price feed",
      thresholdValue: "Active CoinGecko or Solana DEX price",
      scoreImpact: 60,
      citationIds: [],
    });
  }

  const shared = evaluateSharedMarketChecks(snapshot, policy, nowMs, triggers, passedChecks);
  const verdict = computeVerdict(triggers);
  const rawScore = triggers.reduce((sum, t) => sum + t.scoreImpact, 0);
  const riskScore = Math.min(100, verdict === "DENY" ? Math.max(70, rawScore) : rawScore);

  const coreDigestPayload = {
    schemaVersion: "geckoguard.v1",
    mode: "token-audit",
    mint,
    verdict,
    riskScore,
    referenceFairPriceUsd,
    topPoolReserveUsd: shared.topPoolReserveUsd,
    triggerCodes: triggers.map((t) => t.code),
    citationHashes: snapshot.citations.map((c) => c.payloadSha256),
    evaluatedAtIso,
  };

  return {
    schemaVersion: "geckoguard.v1",
    mode: "token-audit",
    mint,
    symbol: snapshot.symbol,
    name: snapshot.name,
    verdict,
    riskScore,
    riskBand: classifyRiskBand(riskScore),
    referenceFairPriceUsd,
    referenceFairPriceSource,
    quotedPriceUsd: null,
    tradeSizeUsd: null,
    divergenceBps: null,
    absDivergenceBps: null,
    estimatedPriceImpactBps: null,
    topPoolReserveUsd: shared.topPoolReserveUsd,
    totalReserveUsd: shared.totalReserveUsd,
    volumeToLiquidityRatio: shared.volumeToLiquidityRatio,
    triggers,
    passedChecks,
    policy,
    snapshot,
    citations: snapshot.citations,
    reportHashSha256: hashCanonicalJson(coreDigestPayload),
    evaluatedAtIso,
    attribution: COINGECKO_ATTRIBUTION,
  };
}

/**
 * Tool 3: Multi-clip liquidity depth simulation and safe maximum clip sizing.
 */
export function checkPoolLiquidityDepth(
  snapshot: TokenMarketSnapshot,
  tradeSizesUsd: number[] = [1_000, 10_000, 50_000, 250_000],
  policy: RiskPolicyConfig = DEFAULT_RISK_POLICY,
  nowMs: number = Date.now(),
): LiquidityDepthReport {
  const mint = assertValidSolanaAddress(snapshot.mint);
  const evaluatedAtIso = new Date(nowMs).toISOString();
  const sortedPools = [...snapshot.topPools].sort((a, b) => b.reserveUsd - a.reserveUsd);
  const bestPool = sortedPools[0] ?? null;
  const topPoolReserveUsd = round2(bestPool?.reserveUsd ?? 0);
  const totalReserveUsd = round2(
    snapshot.totalReserveUsd ?? sortedPools.reduce((sum, pool) => sum + pool.reserveUsd, 0),
  );

  // Maximum single clip that stays within both reserve ratio & impact warning caps.
  const maxByRatio = topPoolReserveUsd * policy.maxTradeToReserveWarnRatio;
  const warnImpactFraction = policy.maxPriceImpactWarnBps / 10_000;
  const maxByImpact =
    warnImpactFraction < 1
      ? ((topPoolReserveUsd / 2) * warnImpactFraction) / (1 - warnImpactFraction)
      : maxByRatio;
  const recommendedMaxSingleClipUsd =
    topPoolReserveUsd < policy.minPoolLiquidityBlockUsd
      ? 0
      : round2(Math.min(maxByRatio, maxByImpact));

  const validSizes = tradeSizesUsd.map((size) => assertPositiveFiniteNumber(size, "tradeSizeUsd"));

  const tiers: LiquidityTierSimulation[] = validSizes.map((size) => {
    const ratio = topPoolReserveUsd > 0 ? round2((size / topPoolReserveUsd) * 10_000) / 10_000 : 1;
    const impactBps = estimateConstantProductImpactBps(size, topPoolReserveUsd);
    let verdict: Verdict = "ALLOW";
    let note = "Executable in a single clip with low AMM impact.";

    if (
      topPoolReserveUsd < policy.minPoolLiquidityBlockUsd ||
      ratio > policy.maxTradeToReserveBlockRatio ||
      impactBps > policy.maxPriceImpactBlockBps
    ) {
      verdict = "DENY";
      note = "Exceeds safe pool capacity; split into TWAP clips or avoid venue.";
    } else if (
      topPoolReserveUsd < policy.minPoolLiquidityWarnUsd ||
      ratio > policy.maxTradeToReserveWarnRatio ||
      impactBps > policy.maxPriceImpactWarnBps
    ) {
      verdict = "WARN";
      note = "Moderate slippage risk; verify aggregator multi-hop split before routing.";
    }

    return {
      tradeSizeUsd: size,
      bestPoolAddress: bestPool?.poolAddress ?? null,
      bestPoolDex: bestPool?.dexId ?? null,
      bestPoolReserveUsd: topPoolReserveUsd,
      tradeToReserveRatio: ratio,
      estimatedPriceImpactBps: impactBps,
      verdict,
      note,
    };
  });

  const reportHashSha256 = hashCanonicalJson({
    schemaVersion: "geckoguard.v1",
    mint,
    topPoolReserveUsd,
    totalReserveUsd,
    recommendedMaxSingleClipUsd,
    tiers,
    citationHashes: snapshot.citations.map((c) => c.payloadSha256),
    evaluatedAtIso,
  });

  return {
    schemaVersion: "geckoguard.v1",
    mint,
    symbol: snapshot.symbol,
    name: snapshot.name,
    totalReserveUsd,
    topPoolReserveUsd,
    poolCount: sortedPools.length,
    recommendedMaxSingleClipUsd,
    tiers,
    pools: sortedPools,
    citations: snapshot.citations,
    reportHashSha256,
    evaluatedAtIso,
    attribution: COINGECKO_ATTRIBUTION,
  };
}

/**
 * Tool 4: Cross-venue comparison of Solana DEX pool prices against CoinGecko global fair price.
 */
export function compareDexVsFairPrice(
  snapshot: TokenMarketSnapshot,
  policy: RiskPolicyConfig = DEFAULT_RISK_POLICY,
  nowMs: number = Date.now(),
): FairPriceComparisonReport {
  const mint = assertValidSolanaAddress(snapshot.mint);
  const evaluatedAtIso = new Date(nowMs).toISOString();
  const fairPrice = snapshot.coingeckoFairPriceUsd;

  const venues: VenuePriceComparison[] = snapshot.topPools.map((pool) => {
    if (fairPrice === null) {
      return {
        poolAddress: pool.poolAddress,
        dexId: pool.dexId,
        pairName: pool.pairName,
        dexPriceUsd: pool.priceUsd,
        reserveUsd: round2(pool.reserveUsd),
        volume24hUsd: round2(pool.volume24hUsd),
        spreadVsFairBps: null,
        absSpreadVsFairBps: null,
        status: "NO_FAIR_REF",
      };
    }

    const spreadBps = computeDivergenceBps(pool.priceUsd, fairPrice);
    const absSpread = round2(Math.abs(spreadBps));
    let status: VenuePriceComparison["status"] = "ALIGNED";
    if (absSpread > policy.maxDivergenceBlockBps) {
      status = "SEVERE_DISLOCATION";
    } else if (absSpread > policy.maxDivergenceWarnBps) {
      status = "DISLOCATED";
    }

    return {
      poolAddress: pool.poolAddress,
      dexId: pool.dexId,
      pairName: pool.pairName,
      dexPriceUsd: pool.priceUsd,
      reserveUsd: round2(pool.reserveUsd),
      volume24hUsd: round2(pool.volume24hUsd),
      spreadVsFairBps: spreadBps,
      absSpreadVsFairBps: absSpread,
      status,
    };
  });

  const vwapVsFairBps =
    fairPrice !== null && snapshot.dexVwapPriceUsd !== null
      ? computeDivergenceBps(snapshot.dexVwapPriceUsd, fairPrice)
      : null;

  const absSpreads = venues
    .map((v) => v.absSpreadVsFairBps)
    .filter((v): v is number => v !== null);
  const maxPoolSpreadBps = absSpreads.length > 0 ? Math.max(...absSpreads) : null;

  let overallStatus: FairPriceComparisonReport["overallStatus"] = "ALIGNED";
  if (fairPrice === null) {
    overallStatus = "UNVERIFIED_FAIR_PRICE";
  } else if (
    (vwapVsFairBps !== null && Math.abs(vwapVsFairBps) > policy.maxDivergenceBlockBps) ||
    venues.some((v) => v.status === "SEVERE_DISLOCATION")
  ) {
    overallStatus = "BLOCK_DISLOCATION";
  } else if (
    (vwapVsFairBps !== null && Math.abs(vwapVsFairBps) > policy.maxDivergenceWarnBps) ||
    venues.some((v) => v.status === "DISLOCATED")
  ) {
    overallStatus = "WARN_DISPERSION";
  }

  const reportHashSha256 = hashCanonicalJson({
    schemaVersion: "geckoguard.v1",
    mint,
    fairPrice,
    dexVwapPriceUsd: snapshot.dexVwapPriceUsd,
    vwapVsFairBps,
    overallStatus,
    venues,
    citationHashes: snapshot.citations.map((c) => c.payloadSha256),
    evaluatedAtIso,
  });

  return {
    schemaVersion: "geckoguard.v1",
    mint,
    symbol: snapshot.symbol,
    name: snapshot.name,
    coingeckoFairPriceUsd: fairPrice,
    dexVwapPriceUsd: snapshot.dexVwapPriceUsd,
    vwapVsFairBps,
    maxPoolSpreadBps,
    overallStatus,
    venues,
    citations: snapshot.citations,
    reportHashSha256,
    evaluatedAtIso,
    attribution: COINGECKO_ATTRIBUTION,
  };
}

/**
 * Tool 5: Builds a compact, verifiable Solana SPL Memo v2 payload anchoring the guardrail verdict
 * and SHA-256 citation digest on Solana Devnet (guaranteed <= 566 bytes).
 */
export function buildDevnetAttestationMemo(
  report: Pick<
    RiskAuditReport,
    | "mint"
    | "symbol"
    | "verdict"
    | "riskScore"
    | "divergenceBps"
    | "topPoolReserveUsd"
    | "reportHashSha256"
    | "evaluatedAtIso"
  >,
  signerPubkey?: string,
): DevnetAttestationMemo {
  const mint = assertValidSolanaAddress(report.mint);
  const validatedSigner = signerPubkey ? assertValidSolanaAddress(signerPubkey, "signerPubkey") : null;

  const cleanSymbol = report.symbol.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 12) || "TOKEN";

  const compactPayload = {
    app: "geckoguard",
    v: 1,
    mint,
    sym: cleanSymbol,
    verdict: report.verdict,
    risk: report.riskScore,
    divBps: report.divergenceBps,
    liqUsd: report.topPoolReserveUsd !== null ? Math.round(report.topPoolReserveUsd) : 0,
    sha256: report.reportHashSha256,
    ts: report.evaluatedAtIso,
    src: "coingecko",
  };

  const memoText = JSON.stringify(compactPayload);
  const byteLength = new TextEncoder().encode(memoText).length;

  return {
    schemaVersion: "geckoguard.memo.v1",
    cluster: "devnet",
    memoProgramId: SOLANA_MEMO_V2_PROGRAM_ID,
    memoText,
    byteLength,
    maxAllowedBytes: 566,
    withinLimit: byteLength <= 566,
    signerPubkey: validatedSigner,
    reportHashSha256: report.reportHashSha256,
    verdict: report.verdict,
    riskScore: report.riskScore,
    mint,
    explorerUrlTemplate: "https://explorer.solana.com/tx/{SIGNATURE}?cluster=devnet",
    generatedAtIso: new Date().toISOString(),
    attribution: COINGECKO_ATTRIBUTION,
  };
}

/**
 * Independently recomputes the canonical SHA-256 digest of a RiskAuditReport to detect
 * any post-evaluation tampering (e.g., mutating quotedPriceUsd, verdict, or citation hashes).
 */
export function verifyReportIntegrity(report: RiskAuditReport): {
  valid: boolean;
  expectedHash: string;
  actualHash: string;
} {
  const coreDigestPayload =
    report.mode === "swap-verification"
      ? {
          schemaVersion: report.schemaVersion,
          mode: report.mode,
          mint: report.mint,
          verdict: report.verdict,
          riskScore: report.riskScore,
          quotedPriceUsd: report.quotedPriceUsd,
          tradeSizeUsd: report.tradeSizeUsd,
          referenceFairPriceUsd: report.referenceFairPriceUsd,
          divergenceBps: report.divergenceBps,
          estimatedPriceImpactBps: report.estimatedPriceImpactBps,
          triggerCodes: report.triggers.map((t) => t.code),
          citationHashes: report.citations.map((c) => c.payloadSha256),
          evaluatedAtIso: report.evaluatedAtIso,
        }
      : {
          schemaVersion: report.schemaVersion,
          mode: report.mode,
          mint: report.mint,
          verdict: report.verdict,
          riskScore: report.riskScore,
          referenceFairPriceUsd: report.referenceFairPriceUsd,
          topPoolReserveUsd: report.topPoolReserveUsd,
          triggerCodes: report.triggers.map((t) => t.code),
          citationHashes: report.citations.map((c) => c.payloadSha256),
          evaluatedAtIso: report.evaluatedAtIso,
        };

  const expectedHash = hashCanonicalJson(coreDigestPayload);
  return {
    valid: expectedHash === report.reportHashSha256,
    expectedHash,
    actualHash: report.reportHashSha256,
  };
}
