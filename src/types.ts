export type ApiTier = "public" | "demo" | "pro";

export type DataOrigin =
  | "live-coingecko"
  | "live-coingecko-pro"
  | "live-geckoterminal"
  | "cached"
  | "offline-fixture";

export type Verdict = "ALLOW" | "WARN" | "DENY";

export type RuleSeverity = "INFO" | "WARN" | "BLOCK";

export type GuardrailRuleCode =
  | "FAIL_CLOSED_DENY"
  | "STALE_QUOTE_BLOCKED"
  | "BPS_DIVERGENCE_BLOCKED"
  | "BPS_DIVERGENCE_WARNING"
  | "THIN_LIQUIDITY_BLOCKED"
  | "THIN_LIQUIDITY_WARNING"
  | "HIGH_PRICE_IMPACT_BLOCKED"
  | "HIGH_PRICE_IMPACT_WARNING"
  | "WASH_VOLUME_WARNING"
  | "EXTREME_VOLATILITY_WARNING"
  | "UNVERIFIED_COINGECKO_LISTING"
  | "LOW_GT_SCORE_WARNING"
  | "POOL_DISPERSION_WARNING"
  | "AUTHORITY_RISK_WARNING"
  | "YOUNG_POOL_WARNING"
  | "ALL_CHECKS_PASSED";

export interface CitationReceipt {
  id: string;
  provider: "coingecko" | "coingecko-pro" | "geckoterminal" | "offline-fixture";
  endpointUrl: string;
  fetchedAtIso: string;
  httpStatus: number;
  origin: DataOrigin;
  payloadSha256: string;
  fieldsUsed: string[];
}

export interface GtScoreDetails {
  pool?: number;
  transaction?: number;
  creation?: number;
  info?: number;
  holders?: number;
}

export interface PoolSnapshot {
  poolAddress: string;
  dexId: string;
  pairName: string;
  priceUsd: number;
  reserveUsd: number;
  volume24hUsd: number;
  priceChange5mPct: number | null;
  priceChange1hPct: number | null;
  priceChange24hPct: number | null;
  buys24h: number | null;
  sells24h: number | null;
  buyers24h: number | null;
  sellers24h: number | null;
  uniqueTraders24h: number | null;
  poolCreatedAtIso: string | null;
}

export interface TokenMarketSnapshot {
  mint: string;
  symbol: string;
  name: string;
  decimals: number | null;
  coingeckoCoinId: string | null;
  coingeckoFairPriceUsd: number | null;
  coingeckoMarketCapUsd: number | null;
  coingeckoVolume24hUsd: number | null;
  coingeckoPriceChange24hPct: number | null;
  coingeckoLastUpdatedIso: string | null;
  dexTopPoolPriceUsd: number | null;
  dexVwapPriceUsd: number | null;
  fdvUsd: number | null;
  totalReserveUsd: number | null;
  dexVolume24hUsd: number | null;
  gtScore: number | null;
  gtScoreDetails: GtScoreDetails | null;
  mintAuthorityRevoked: boolean | null;
  freezeAuthorityRevoked: boolean | null;
  topHolderConcentrationPct: number | null;
  topPools: PoolSnapshot[];
  citations: CitationReceipt[];
  origins: DataOrigin[];
  fetchedAtIso: string;
  warnings: string[];
}

export interface RiskPolicyConfig {
  maxDivergenceWarnBps: number;
  maxDivergenceBlockBps: number;
  minPoolLiquidityWarnUsd: number;
  minPoolLiquidityBlockUsd: number;
  maxTradeToReserveWarnRatio: number;
  maxTradeToReserveBlockRatio: number;
  maxPriceImpactWarnBps: number;
  maxPriceImpactBlockBps: number;
  maxVolatility24hWarnPct: number;
  maxWashVolumeToLiquidityWarnRatio: number;
  maxBuySellImbalanceWarnRatio: number;
  minGtScoreWarn: number;
  minPoolAgeHoursWarn: number;
  maxQuoteAgeSeconds: number;
  failClosedOnMissingPrice: boolean;
}

export interface SwapQuoteInput {
  mint: string;
  quotedPriceUsd: number;
  tradeSizeUsd: number;
  side?: "buy" | "sell";
  dexVenue?: string;
  quoteTimestampIso?: string;
}

export interface RuleTrigger {
  code: GuardrailRuleCode;
  severity: RuleSeverity;
  title: string;
  detail: string;
  observedValue: string;
  thresholdValue: string;
  scoreImpact: number;
  citationIds: string[];
}

export interface RiskAuditReport {
  schemaVersion: "geckoguard.v1";
  mode: "swap-verification" | "token-audit";
  mint: string;
  symbol: string;
  name: string;
  verdict: Verdict;
  riskScore: number;
  riskBand: "LOW" | "ELEVATED" | "HIGH" | "CRITICAL";
  referenceFairPriceUsd: number | null;
  referenceFairPriceSource: "coingecko-spot" | "dex-vwap" | "none";
  quotedPriceUsd: number | null;
  tradeSizeUsd: number | null;
  divergenceBps: number | null;
  absDivergenceBps: number | null;
  estimatedPriceImpactBps: number | null;
  topPoolReserveUsd: number | null;
  totalReserveUsd: number | null;
  volumeToLiquidityRatio: number | null;
  triggers: RuleTrigger[];
  passedChecks: string[];
  policy: RiskPolicyConfig;
  snapshot: TokenMarketSnapshot;
  citations: CitationReceipt[];
  reportHashSha256: string;
  evaluatedAtIso: string;
  attribution: string;
}

export interface LiquidityTierSimulation {
  tradeSizeUsd: number;
  bestPoolAddress: string | null;
  bestPoolDex: string | null;
  bestPoolReserveUsd: number;
  tradeToReserveRatio: number;
  estimatedPriceImpactBps: number;
  verdict: Verdict;
  note: string;
}

export interface LiquidityDepthReport {
  schemaVersion: "geckoguard.v1";
  mint: string;
  symbol: string;
  name: string;
  totalReserveUsd: number;
  topPoolReserveUsd: number;
  poolCount: number;
  recommendedMaxSingleClipUsd: number;
  tiers: LiquidityTierSimulation[];
  pools: PoolSnapshot[];
  citations: CitationReceipt[];
  reportHashSha256: string;
  evaluatedAtIso: string;
  attribution: string;
}

export interface VenuePriceComparison {
  poolAddress: string;
  dexId: string;
  pairName: string;
  dexPriceUsd: number;
  reserveUsd: number;
  volume24hUsd: number;
  spreadVsFairBps: number | null;
  absSpreadVsFairBps: number | null;
  status: "ALIGNED" | "DISLOCATED" | "SEVERE_DISLOCATION" | "NO_FAIR_REF";
}

export interface FairPriceComparisonReport {
  schemaVersion: "geckoguard.v1";
  mint: string;
  symbol: string;
  name: string;
  coingeckoFairPriceUsd: number | null;
  dexVwapPriceUsd: number | null;
  vwapVsFairBps: number | null;
  maxPoolSpreadBps: number | null;
  overallStatus: "ALIGNED" | "WARN_DISPERSION" | "BLOCK_DISLOCATION" | "UNVERIFIED_FAIR_PRICE";
  venues: VenuePriceComparison[];
  citations: CitationReceipt[];
  reportHashSha256: string;
  evaluatedAtIso: string;
  attribution: string;
}

export interface DevnetAttestationMemo {
  schemaVersion: "geckoguard.memo.v1";
  cluster: "devnet";
  memoProgramId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  memoText: string;
  byteLength: number;
  maxAllowedBytes: 566;
  withinLimit: boolean;
  signerPubkey: string | null;
  reportHashSha256: string;
  verdict: Verdict;
  riskScore: number;
  mint: string;
  explorerUrlTemplate: string;
  generatedAtIso: string;
  attribution: string;
}
