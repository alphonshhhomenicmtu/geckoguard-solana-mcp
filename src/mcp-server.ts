#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CoinGeckoSolanaClient, createClientFromEnv } from "./coingecko-client.js";
import {
  auditTokenRisk,
  buildDevnetAttestationMemo,
  checkPoolLiquidityDepth,
  COINGECKO_ATTRIBUTION,
  compareDexVsFairPrice,
  DEFAULT_RISK_POLICY,
  loadPolicyFromEnv,
  verifySwapQuote,
} from "./risk-engine.js";
import type { RiskPolicyConfig } from "./types.js";
import { isValidSolanaAddress, redactSecrets } from "./validation.js";

const solanaMintSchema = z
  .string()
  .trim()
  .refine((val) => isValidSolanaAddress(val), {
    message: "Must be a valid 32-byte Base58 Solana mint address.",
  });

const policyOverrideSchema = z
  .object({
    maxDivergenceWarnBps: z.number().positive().optional(),
    maxDivergenceBlockBps: z.number().positive().optional(),
    minPoolLiquidityWarnUsd: z.number().positive().optional(),
    minPoolLiquidityBlockUsd: z.number().positive().optional(),
    maxTradeToReserveWarnRatio: z.number().positive().max(1).optional(),
    maxTradeToReserveBlockRatio: z.number().positive().max(1).optional(),
    maxPriceImpactWarnBps: z.number().positive().optional(),
    maxPriceImpactBlockBps: z.number().positive().optional(),
    maxVolatility24hWarnPct: z.number().positive().optional(),
    maxWashVolumeToLiquidityWarnRatio: z.number().positive().optional(),
    maxQuoteAgeSeconds: z.number().positive().optional(),
    failClosedOnMissingPrice: z.boolean().optional(),
  })
  .optional();

export interface CreateServerOptions {
  client?: CoinGeckoSolanaClient;
  policy?: RiskPolicyConfig;
}

function toToolResult(payload: unknown, isError = false) {
  return {
    isError,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export function createGeckoGuardMcpServer(options: CreateServerOptions = {}): McpServer {
  const client = options.client ?? createClientFromEnv();
  const basePolicy = options.policy ?? loadPolicyFromEnv();

  const server = new McpServer({
    name: "geckoguard-solana-mcp",
    version: "1.0.0",
  });

  server.resource(
    "default-risk-policy",
    "geckoguard://policy/default",
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              policy: basePolicy,
              defaults: DEFAULT_RISK_POLICY,
              apiTier: client.getTier(),
              attribution: COINGECKO_ATTRIBUTION,
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  // Tool 1: verify_solana_swap_quote
  server.tool(
    "verify_solana_swap_quote",
    "Verify a proposed Solana DEX swap quote against CoinGecko fair price and live Solana pool liquidity. Returns ALLOW, WARN, or DENY with rule triggers, slippage impact, and SHA-256 citation receipts.",
    {
      mint: solanaMintSchema.describe("Solana SPL token mint address (Base58)."),
      quotedPriceUsd: z
        .number()
        .positive()
        .describe("Proposed execution price per token in USD returned by the DEX router."),
      tradeSizeUsd: z
        .number()
        .positive()
        .describe("Proposed trade notional size in USD."),
      side: z.enum(["buy", "sell"]).optional().describe("Trade direction."),
      dexVenue: z.string().max(64).optional().describe("Optional Solana DEX venue name (e.g., raydium, meteora, orca)."),
      quoteTimestampIso: z
        .string()
        .optional()
        .describe("Optional ISO-8601 timestamp when the swap quote was produced."),
      policyOverrides: policyOverrideSchema.describe("Optional threshold overrides for this check."),
      offlineFixture: z
        .boolean()
        .optional()
        .describe("Use deterministic offline snapshot fixture when testing without live network."),
    },
    async (args) => {
      try {
        const snapshot = await client.getTokenMarketSnapshot(args.mint, {
          forceFixture: args.offlineFixture,
        });
        const mergedPolicy: RiskPolicyConfig = { ...basePolicy, ...(args.policyOverrides ?? {}) };
        const report = verifySwapQuote(
          snapshot,
          {
            mint: args.mint,
            quotedPriceUsd: args.quotedPriceUsd,
            tradeSizeUsd: args.tradeSizeUsd,
            side: args.side,
            dexVenue: args.dexVenue,
            quoteTimestampIso: args.quoteTimestampIso,
          },
          mergedPolicy,
        );
        return toToolResult(report);
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        return toToolResult({ error: message, verdict: "DENY", code: "FAIL_CLOSED_DENY" }, true);
      }
    },
  );

  // Tool 2: audit_solana_token_risk
  server.tool(
    "audit_solana_token_risk",
    "Run a grounded pre-trade due-diligence audit on any Solana SPL token using CoinGecko spot data and Solana DEX pool telemetry. Detects thin liquidity, wash volume, extreme volatility, mutable authorities, and unindexed mints.",
    {
      mint: solanaMintSchema.describe("Solana SPL token mint address (Base58)."),
      policyOverrides: policyOverrideSchema.describe("Optional risk policy overrides."),
      offlineFixture: z.boolean().optional().describe("Use deterministic offline fixture."),
    },
    async (args) => {
      try {
        const snapshot = await client.getTokenMarketSnapshot(args.mint, {
          forceFixture: args.offlineFixture,
        });
        const mergedPolicy: RiskPolicyConfig = { ...basePolicy, ...(args.policyOverrides ?? {}) };
        const report = auditTokenRisk(snapshot, mergedPolicy);
        return toToolResult(report);
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        return toToolResult({ error: message, verdict: "DENY", code: "FAIL_CLOSED_DENY" }, true);
      }
    },
  );

  // Tool 3: check_pool_liquidity_depth
  server.tool(
    "check_pool_liquidity_depth",
    "Simulate constant-product AMM price impact across multiple USD trade clip sizes on Solana DEX pools and compute the recommended maximum safe single-clip size.",
    {
      mint: solanaMintSchema.describe("Solana SPL token mint address (Base58)."),
      tradeSizesUsd: z
        .array(z.number().positive())
        .min(1)
        .max(10)
        .optional()
        .describe("List of USD notional sizes to simulate (defaults to [1000, 10000, 50000, 250000])."),
      policyOverrides: policyOverrideSchema.describe("Optional policy overrides."),
      offlineFixture: z.boolean().optional().describe("Use deterministic offline fixture."),
    },
    async (args) => {
      try {
        const snapshot = await client.getTokenMarketSnapshot(args.mint, {
          forceFixture: args.offlineFixture,
        });
        const mergedPolicy: RiskPolicyConfig = { ...basePolicy, ...(args.policyOverrides ?? {}) };
        const report = checkPoolLiquidityDepth(snapshot, args.tradeSizesUsd, mergedPolicy);
        return toToolResult(report);
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        return toToolResult({ error: message }, true);
      }
    },
  );

  // Tool 4: compare_dex_vs_coingecko_fair_price
  server.tool(
    "compare_dex_vs_coingecko_fair_price",
    "Compare CoinGecko global spot fair price against every top Solana DEX pool (Raydium, Meteora, Orca, PumpSwap) to uncover stale pools, arbitrage spreads, or oracle dislocation in basis points.",
    {
      mint: solanaMintSchema.describe("Solana SPL token mint address (Base58)."),
      policyOverrides: policyOverrideSchema.describe("Optional divergence thresholds."),
      offlineFixture: z.boolean().optional().describe("Use deterministic offline fixture."),
    },
    async (args) => {
      try {
        const snapshot = await client.getTokenMarketSnapshot(args.mint, {
          forceFixture: args.offlineFixture,
        });
        const mergedPolicy: RiskPolicyConfig = { ...basePolicy, ...(args.policyOverrides ?? {}) };
        const report = compareDexVsFairPrice(snapshot, mergedPolicy);
        return toToolResult(report);
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        return toToolResult({ error: message }, true);
      }
    },
  );

  // Tool 5: build_devnet_attestation_memo
  server.tool(
    "build_devnet_attestation_memo",
    "Run a guardrail evaluation and package the resulting verdict and SHA-256 citation digest into a compact Solana SPL Memo v2 payload ready to sign and anchor on Solana Devnet.",
    {
      mint: solanaMintSchema.describe("Solana SPL token mint address (Base58)."),
      quotedPriceUsd: z
        .number()
        .positive()
        .optional()
        .describe("Optional DEX swap quote USD price; if provided runs swap verification instead of token audit."),
      tradeSizeUsd: z
        .number()
        .positive()
        .optional()
        .describe("Optional swap notional size in USD (required when quotedPriceUsd is provided)."),
      signerPubkey: z
        .string()
        .trim()
        .refine((val) => isValidSolanaAddress(val), {
          message: "signerPubkey must be a valid 32-byte Base58 Solana public key.",
        })
        .optional()
        .describe("Optional Solana Devnet signer public key."),
      offlineFixture: z.boolean().optional().describe("Use deterministic offline fixture."),
    },
    async (args) => {
      try {
        const snapshot = await client.getTokenMarketSnapshot(args.mint, {
          forceFixture: args.offlineFixture,
        });
        const report =
          args.quotedPriceUsd !== undefined
            ? verifySwapQuote(
                snapshot,
                {
                  mint: args.mint,
                  quotedPriceUsd: args.quotedPriceUsd,
                  tradeSizeUsd: args.tradeSizeUsd ?? 5_000,
                },
                basePolicy,
              )
            : auditTokenRisk(snapshot, basePolicy);

        const memo = buildDevnetAttestationMemo(report, args.signerPubkey);
        return toToolResult({
          memo,
          auditSummary: {
            verdict: report.verdict,
            riskScore: report.riskScore,
            riskBand: report.riskBand,
            divergenceBps: report.divergenceBps,
            topPoolReserveUsd: report.topPoolReserveUsd,
            reportHashSha256: report.reportHashSha256,
            citationCount: report.citations.length,
          },
        });
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        return toToolResult({ error: message }, true);
      }
    },
  );

  return server;
}

async function main() {
  const server = createGeckoGuardMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`[geckoguard-mcp] fatal error: ${msg}\n`);
    process.exit(1);
  });
}
