import { hashCanonicalJson } from "./hash.js";
import type { CitationReceipt, TokenMarketSnapshot } from "./types.js";

export const KNOWN_MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  WIF: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
  // Valid 32-byte Base58 synthetic mint strictly for offline thin-pool rug drills.
  RUG_DRILL: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
} as const;

export interface PresetScenario {
  id: string;
  label: string;
  badge: string;
  mint: string;
  description: string;
  suggestedTradeSizeUsd: number;
  suggestedQuotedPriceMultiplier: number;
  forceFixture?: boolean;
  isAdversarial?: boolean;
}

export const CONSOLE_PRESETS: PresetScenario[] = [
  {
    id: "sol-live",
    label: "SOL",
    badge: "Blue-Chip",
    mint: KNOWN_MINTS.SOL,
    description: "Wrapped SOL live fair-price & deep liquidity baseline.",
    suggestedTradeSizeUsd: 10_000,
    suggestedQuotedPriceMultiplier: 1.0012,
  },
  {
    id: "jup-live",
    label: "JUP",
    badge: "DeFi",
    mint: KNOWN_MINTS.JUP,
    description: "Jupiter Exchange token live cross-venue guardrail check.",
    suggestedTradeSizeUsd: 5_000,
    suggestedQuotedPriceMultiplier: 1.0018,
  },
  {
    id: "bonk-live",
    label: "BONK",
    badge: "Community",
    mint: KNOWN_MINTS.BONK,
    description: "Bonk high-turnover meme liquidity & volatility audit.",
    suggestedTradeSizeUsd: 5_000,
    suggestedQuotedPriceMultiplier: 1.0025,
  },
  {
    id: "wif-live",
    label: "WIF",
    badge: "Meme",
    mint: KNOWN_MINTS.WIF,
    description: "dogwifhat pool depth and cross-DEX dispersion audit.",
    suggestedTradeSizeUsd: 5_000,
    suggestedQuotedPriceMultiplier: 1.002,
  },
  {
    id: "drill-spoofed-quote",
    label: "Exploit: Spoofed Quote (+11.4%)",
    badge: "ADVERSARIAL",
    mint: KNOWN_MINTS.JUP,
    description: "Simulates a poisoned or stale DEX router quoting JUP 11.4% above CoinGecko fair value.",
    suggestedTradeSizeUsd: 15_000,
    suggestedQuotedPriceMultiplier: 1.114,
    isAdversarial: true,
  },
  {
    id: "drill-thin-pool-rug",
    label: "Exploit: Thin-Pool Rug Mint",
    badge: "ADVERSARIAL",
    mint: KNOWN_MINTS.RUG_DRILL,
    description: "Simulates an unindexed Solana micro-cap with $6.8k reserve, active freeze authority, and wash-volume spikes.",
    suggestedTradeSizeUsd: 4_500,
    suggestedQuotedPriceMultiplier: 1.065,
    forceFixture: true,
    isAdversarial: true,
  },
];

function makeFixtureCitation(
  id: string,
  endpointUrl: string,
  payload: unknown,
  fieldsUsed: string[],
  fetchedAtIso: string,
): CitationReceipt {
  return {
    id,
    provider: "offline-fixture",
    endpointUrl,
    fetchedAtIso,
    httpStatus: 200,
    origin: "offline-fixture",
    payloadSha256: hashCanonicalJson(payload),
    fieldsUsed,
  };
}

export function getOfflineFixtureSnapshot(mint: string): TokenMarketSnapshot | null {
  const ts = "2026-12-05T10:46:00.000Z";

  if (mint === KNOWN_MINTS.SOL) {
    const cgPayload = {
      solana: {
        usd: 57.09,
        usd_market_cap: 33_807_951_039,
        usd_24h_vol: 9_974_686_889,
        usd_24h_change: -15.26,
      },
    };
    const gtPayload = {
      address: mint,
      symbol: "SOL",
      price_usd: "57.14",
      total_reserve_in_usd: "84210000",
    };
    return {
      mint,
      symbol: "SOL",
      name: "Wrapped SOL",
      decimals: 9,
      coingeckoCoinId: "solana",
      coingeckoFairPriceUsd: 57.09,
      coingeckoMarketCapUsd: 33_807_951_039,
      coingeckoVolume24hUsd: 9_974_686_889,
      coingeckoPriceChange24hPct: -15.26,
      coingeckoLastUpdatedIso: ts,
      dexTopPoolPriceUsd: 57.14,
      dexVwapPriceUsd: 57.12,
      fdvUsd: 33_807_951_039,
      totalReserveUsd: 84_210_000,
      dexVolume24hUsd: 412_500_000,
      gtScore: 96.4,
      gtScoreDetails: { pool: 98, transaction: 100, creation: 100, info: 95, holders: 92 },
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      topHolderConcentrationPct: 8.4,
      topPools: [
        {
          poolAddress: "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
          dexId: "raydium",
          pairName: "SOL / USDC",
          priceUsd: 57.14,
          reserveUsd: 38_900_000,
          volume24hUsd: 198_400_000,
          priceChange5mPct: 0.08,
          priceChange1hPct: -0.42,
          priceChange24hPct: -15.2,
          buys24h: 84_120,
          sells24h: 81_940,
          buyers24h: 14_200,
          sellers24h: 13_890,
          uniqueTraders24h: 22_450,
          poolCreatedAtIso: "2021-06-14T00:00:00Z",
        },
        {
          poolAddress: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
          dexId: "orca",
          pairName: "SOL / USDC",
          priceUsd: 57.11,
          reserveUsd: 26_400_000,
          volume24hUsd: 134_800_000,
          priceChange5mPct: 0.06,
          priceChange1hPct: -0.45,
          priceChange24hPct: -15.24,
          buys24h: 62_400,
          sells24h: 60_800,
          buyers24h: 11_100,
          sellers24h: 10_750,
          uniqueTraders24h: 17_800,
          poolCreatedAtIso: "2022-04-12T00:00:00Z",
        },
        {
          poolAddress: "BGm1tav58oGcsQJehL9WXBFXF7D27vZsKefj4xJKD5Y",
          dexId: "meteora",
          pairName: "SOL / USDC",
          priceUsd: 57.09,
          reserveUsd: 18_910_000,
          volume24hUsd: 79_300_000,
          priceChange5mPct: 0.04,
          priceChange1hPct: -0.48,
          priceChange24hPct: -15.28,
          buys24h: 41_200,
          sells24h: 40_150,
          buyers24h: 8_420,
          sellers24h: 8_190,
          uniqueTraders24h: 13_610,
          poolCreatedAtIso: "2023-11-20T00:00:00Z",
        },
      ],
      citations: [
        makeFixtureCitation(
          "cite-1",
          "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true",
          cgPayload,
          ["coingeckoFairPriceUsd", "coingeckoMarketCapUsd", "coingeckoVolume24hUsd", "coingeckoPriceChange24hPct"],
          ts,
        ),
        makeFixtureCitation(
          "cite-2",
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}?include=top_pools`,
          gtPayload,
          ["dexTopPoolPriceUsd", "totalReserveUsd", "topPools"],
          ts,
        ),
      ],
      origins: ["offline-fixture"],
      fetchedAtIso: ts,
      warnings: ["Using deterministic snapshot fallback (offline or public rate limit active)."],
    };
  }

  if (mint === KNOWN_MINTS.JUP) {
    const cgPayload = {
      [mint]: {
        usd: 0.185411,
        usd_market_cap: 615_446_472,
        usd_24h_vol: 62_051_225,
        usd_24h_change: -18.85,
      },
    };
    const gtPayload = {
      address: mint,
      symbol: "JUP",
      price_usd: "0.186214",
      total_reserve_in_usd: "3112425.70",
      gt_score: 89.61,
    };
    return {
      mint,
      symbol: "JUP",
      name: "Jupiter",
      decimals: 6,
      coingeckoCoinId: "jupiter-exchange-solana",
      coingeckoFairPriceUsd: 0.185411,
      coingeckoMarketCapUsd: 615_446_472,
      coingeckoVolume24hUsd: 62_051_225,
      coingeckoPriceChange24hPct: -18.85,
      coingeckoLastUpdatedIso: ts,
      dexTopPoolPriceUsd: 0.186214,
      dexVwapPriceUsd: 0.18583,
      fdvUsd: 1_277_708_966,
      totalReserveUsd: 3_112_425.7,
      dexVolume24hUsd: 11_037_546.51,
      gtScore: 89.61,
      gtScoreDetails: { pool: 85.71, transaction: 100, creation: 100, info: 90, holders: 72 },
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      topHolderConcentrationPct: 16.5,
      topPools: [
        {
          poolAddress: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
          dexId: "meteora",
          pairName: "JUP / SOL",
          priceUsd: 0.186214,
          reserveUsd: 1_306_580,
          volume24hUsd: 4_020_525,
          priceChange5mPct: -0.04,
          priceChange1hPct: -0.61,
          priceChange24hPct: -18.95,
          buys24h: 1_592,
          sells24h: 1_546,
          buyers24h: 241,
          sellers24h: 224,
          uniqueTraders24h: 370,
          poolCreatedAtIso: "2024-03-19T03:11:43Z",
        },
        {
          poolAddress: "C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz",
          dexId: "orca",
          pairName: "JUP / USDC",
          priceUsd: 0.185375,
          reserveUsd: 1_085_420,
          volume24hUsd: 3_890_120,
          priceChange5mPct: -0.02,
          priceChange1hPct: -0.58,
          priceChange24hPct: -18.88,
          buys24h: 1_210,
          sells24h: 1_195,
          buyers24h: 215,
          sellers24h: 208,
          uniqueTraders24h: 342,
          poolCreatedAtIso: "2024-02-01T00:00:00Z",
        },
        {
          poolAddress: "HfgjZDmexhFVD28Vkb1NbQwWeXP3uDcVTLPjSGHmRHhL",
          dexId: "raydium",
          pairName: "JUP / SOL",
          priceUsd: 0.18581,
          reserveUsd: 720_425,
          volume24hUsd: 3_126_901,
          priceChange5mPct: -0.05,
          priceChange1hPct: -0.64,
          priceChange24hPct: -18.91,
          buys24h: 980,
          sells24h: 940,
          buyers24h: 175,
          sellers24h: 168,
          uniqueTraders24h: 288,
          poolCreatedAtIso: "2024-01-31T15:00:00Z",
        },
      ],
      citations: [
        makeFixtureCitation(
          "cite-1",
          `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true`,
          cgPayload,
          ["coingeckoFairPriceUsd", "coingeckoMarketCapUsd", "coingeckoVolume24hUsd", "coingeckoPriceChange24hPct"],
          ts,
        ),
        makeFixtureCitation(
          "cite-2",
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}?include=top_pools`,
          gtPayload,
          ["dexTopPoolPriceUsd", "totalReserveUsd", "topPools", "gtScore"],
          ts,
        ),
      ],
      origins: ["offline-fixture"],
      fetchedAtIso: ts,
      warnings: ["Using deterministic snapshot fallback (offline or public rate limit active)."],
    };
  }

  if (mint === KNOWN_MINTS.BONK) {
    const cgPayload = {
      [mint]: {
        usd: 0.000001742,
        usd_market_cap: 153_181_678,
        usd_24h_vol: 29_420_000,
        usd_24h_change: -11.4,
      },
    };
    const gtPayload = {
      address: mint,
      symbol: "BONK",
      price_usd: "0.000001741",
      total_reserve_in_usd: "1251604.49",
    };
    return {
      mint,
      symbol: "BONK",
      name: "Bonk",
      decimals: 5,
      coingeckoCoinId: "bonk",
      coingeckoFairPriceUsd: 0.000001742,
      coingeckoMarketCapUsd: 153_181_678,
      coingeckoVolume24hUsd: 29_420_000,
      coingeckoPriceChange24hPct: -11.4,
      coingeckoLastUpdatedIso: ts,
      dexTopPoolPriceUsd: 0.000001741,
      dexVwapPriceUsd: 0.0000017415,
      fdvUsd: 153_181_678,
      totalReserveUsd: 1_251_604.49,
      dexVolume24hUsd: 1_301_908.02,
      gtScore: 86.2,
      gtScoreDetails: { pool: 84, transaction: 96, creation: 100, info: 82, holders: 69 },
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      topHolderConcentrationPct: 19.8,
      topPools: [
        {
          poolAddress: "5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9",
          dexId: "orca",
          pairName: "BONK / SOL",
          priceUsd: 0.000001741,
          reserveUsd: 642_100,
          volume24hUsd: 698_200,
          priceChange5mPct: 0.12,
          priceChange1hPct: -0.35,
          priceChange24hPct: -11.32,
          buys24h: 2_310,
          sells24h: 2_190,
          buyers24h: 495,
          sellers24h: 468,
          uniqueTraders24h: 812,
          poolCreatedAtIso: "2023-01-05T00:00:00Z",
        },
        {
          poolAddress: "31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777",
          dexId: "raydium",
          pairName: "BONK / USDC",
          priceUsd: 0.000001743,
          reserveUsd: 609_504,
          volume24hUsd: 603_708,
          priceChange5mPct: 0.1,
          priceChange1hPct: -0.4,
          priceChange24hPct: -11.45,
          buys24h: 1_840,
          sells24h: 1_795,
          buyers24h: 410,
          sellers24h: 392,
          uniqueTraders24h: 690,
          poolCreatedAtIso: "2023-02-12T00:00:00Z",
        },
      ],
      citations: [
        makeFixtureCitation(
          "cite-1",
          `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true`,
          cgPayload,
          ["coingeckoFairPriceUsd", "coingeckoMarketCapUsd", "coingeckoVolume24hUsd", "coingeckoPriceChange24hPct"],
          ts,
        ),
        makeFixtureCitation(
          "cite-2",
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}?include=top_pools`,
          gtPayload,
          ["dexTopPoolPriceUsd", "totalReserveUsd", "topPools"],
          ts,
        ),
      ],
      origins: ["offline-fixture"],
      fetchedAtIso: ts,
      warnings: ["Using deterministic snapshot fallback (offline or public rate limit active)."],
    };
  }

  if (mint === KNOWN_MINTS.WIF) {
    const cgPayload = {
      [mint]: {
        usd: 0.4125,
        usd_market_cap: 412_080_000,
        usd_24h_vol: 84_150_000,
        usd_24h_change: -9.74,
      },
    };
    const gtPayload = {
      address: mint,
      symbol: "WIF",
      price_usd: "0.4132",
      total_reserve_in_usd: "4982100.00",
    };
    return {
      mint,
      symbol: "WIF",
      name: "dogwifhat",
      decimals: 6,
      coingeckoCoinId: "dogwifcoin",
      coingeckoFairPriceUsd: 0.4125,
      coingeckoMarketCapUsd: 412_080_000,
      coingeckoVolume24hUsd: 84_150_000,
      coingeckoPriceChange24hPct: -9.74,
      coingeckoLastUpdatedIso: ts,
      dexTopPoolPriceUsd: 0.4132,
      dexVwapPriceUsd: 0.4129,
      fdvUsd: 412_080_000,
      totalReserveUsd: 4_982_100,
      dexVolume24hUsd: 19_420_000,
      gtScore: 91.2,
      gtScoreDetails: { pool: 92, transaction: 100, creation: 100, info: 86, holders: 78 },
      mintAuthorityRevoked: true,
      freezeAuthorityRevoked: true,
      topHolderConcentrationPct: 14.2,
      topPools: [
        {
          poolAddress: "EP2ib6dYdEeqD8MfE2ezHCxX3kP3K2eLKbdJH3cqaMpF",
          dexId: "raydium",
          pairName: "WIF / SOL",
          priceUsd: 0.4132,
          reserveUsd: 3_120_000,
          volume24hUsd: 12_210_000,
          priceChange5mPct: 0.05,
          priceChange1hPct: -0.22,
          priceChange24hPct: -9.7,
          buys24h: 4_810,
          sells24h: 4_620,
          buyers24h: 920,
          sellers24h: 880,
          uniqueTraders24h: 1_510,
          poolCreatedAtIso: "2023-11-24T00:00:00Z",
        },
        {
          poolAddress: "6q7g8k7A5q1wT7o8eD7wT7r5kP9mL2cV4xN8bQ3zR6uY",
          dexId: "meteora",
          pairName: "WIF / USDC",
          priceUsd: 0.4124,
          reserveUsd: 1_862_100,
          volume24hUsd: 7_210_000,
          priceChange5mPct: 0.03,
          priceChange1hPct: -0.25,
          priceChange24hPct: -9.78,
          buys24h: 2_920,
          sells24h: 2_890,
          buyers24h: 615,
          sellers24h: 590,
          uniqueTraders24h: 1_040,
          poolCreatedAtIso: "2024-01-18T00:00:00Z",
        },
      ],
      citations: [
        makeFixtureCitation(
          "cite-1",
          `https://api.coingecko.com/api/v3/simple/token_price/solana?contract_addresses=${mint}&vs_currencies=usd&include_market_cap=true&include_24hr_vol=true&include_24hr_change=true`,
          cgPayload,
          ["coingeckoFairPriceUsd", "coingeckoMarketCapUsd", "coingeckoVolume24hUsd", "coingeckoPriceChange24hPct"],
          ts,
        ),
        makeFixtureCitation(
          "cite-2",
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}?include=top_pools`,
          gtPayload,
          ["dexTopPoolPriceUsd", "totalReserveUsd", "topPools"],
          ts,
        ),
      ],
      origins: ["offline-fixture"],
      fetchedAtIso: ts,
      warnings: ["Using deterministic snapshot fallback (offline or public rate limit active)."],
    };
  }

  if (mint === KNOWN_MINTS.RUG_DRILL) {
    const gtPayload = {
      address: mint,
      symbol: "RUGX",
      name: "ThinPool MicroCap Drill",
      price_usd: "0.00421",
      total_reserve_in_usd: "6840.00",
      volume_usd: { h24: "218500.00" },
      gt_score: 21.5,
    };
    return {
      mint,
      symbol: "RUGX",
      name: "ThinPool MicroCap Drill",
      decimals: 6,
      coingeckoCoinId: null,
      coingeckoFairPriceUsd: null,
      coingeckoMarketCapUsd: null,
      coingeckoVolume24hUsd: null,
      coingeckoPriceChange24hPct: null,
      coingeckoLastUpdatedIso: null,
      dexTopPoolPriceUsd: 0.00421,
      dexVwapPriceUsd: 0.00421,
      fdvUsd: 4_210_000,
      totalReserveUsd: 6_840,
      dexVolume24hUsd: 218_500,
      gtScore: 21.5,
      gtScoreDetails: { pool: 18, transaction: 35, creation: 10, info: 20, holders: 24 },
      mintAuthorityRevoked: false,
      freezeAuthorityRevoked: false,
      topHolderConcentrationPct: 68.4,
      topPools: [
        {
          poolAddress: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
          dexId: "pumpswap",
          pairName: "RUGX / SOL",
          priceUsd: 0.00421,
          reserveUsd: 6_840,
          volume24hUsd: 218_500,
          priceChange5mPct: 14.8,
          priceChange1hPct: 48.2,
          priceChange24hPct: 162.4,
          buys24h: 1_240,
          sells24h: 118,
          buyers24h: 28,
          sellers24h: 14,
          uniqueTraders24h: 31,
          poolCreatedAtIso: "2026-12-05T07:20:00Z",
        },
      ],
      citations: [
        makeFixtureCitation(
          "cite-1",
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${mint}?include=top_pools`,
          gtPayload,
          ["dexTopPoolPriceUsd", "totalReserveUsd", "dexVolume24hUsd", "topPools", "gtScore"],
          ts,
        ),
      ],
      origins: ["offline-fixture"],
      fetchedAtIso: ts,
      warnings: [
        "Adversarial thin-pool rug drill snapshot active (unindexed on CoinGecko spot, $6.8k reserve, active mint/freeze authority).",
      ],
    };
  }

  return null;
}
