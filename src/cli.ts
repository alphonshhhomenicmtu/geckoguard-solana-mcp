#!/usr/bin/env node
import { createClientFromEnv } from "./coingecko-client.js";
import { KNOWN_MINTS } from "./fixtures.js";
import {
  auditTokenRisk,
  buildDevnetAttestationMemo,
  checkPoolLiquidityDepth,
  COINGECKO_ATTRIBUTION,
  compareDexVsFairPrice,
  loadPolicyFromEnv,
  verifySwapQuote,
} from "./risk-engine.js";
import { redactSecrets } from "./validation.js";

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function resolveMintAlias(input: string): string {
  const upper = input.trim().toUpperCase();
  if (upper in KNOWN_MINTS) {
    return KNOWN_MINTS[upper as keyof typeof KNOWN_MINTS];
  }
  return input.trim();
}

function printUsage(): void {
  const usage = `
GeckoGuard Solana CLI - Grounded Pre-Trade Risk & Rug Guardrail
${COINGECKO_ATTRIBUTION}

Commands:
  audit <mint|SOL|JUP|BONK|WIF> [--offline] [--json]
  verify-swap --mint <mint> --quoted-price <usd> --trade-size <usd> [--offline] [--json]
  liquidity <mint> [--sizes 1000,10000,50000] [--offline] [--json]
  compare <mint> [--offline] [--json]
  memo <mint> [--signer <pubkey>] [--offline] [--json]

Examples:
  npm run audit -- audit JUP
  npm run audit -- verify-swap --mint JUP --quoted-price 0.21 --trade-size 15000 --offline
  npm run audit -- liquidity SOL --sizes 5000,25000,100000
`;
  process.stdout.write(usage.trimStart());
}

async function run(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  const offline = hasFlag(args, "--offline");
  const jsonOutput = hasFlag(args, "--json");
  const client = createClientFromEnv(process.env, { offlineOnly: offline });
  const policy = loadPolicyFromEnv();

  if (command === "audit") {
    const rawMint = args[1] ?? parseFlag(args, "--mint");
    if (!rawMint) {
      throw new Error("Missing token mint or alias (e.g., JUP, SOL, BONK, WIF).");
    }
    const mint = resolveMintAlias(rawMint);
    const snapshot = await client.getTokenMarketSnapshot(mint, { forceFixture: offline });
    const report = auditTokenRisk(snapshot, policy);

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `GeckoGuard Token Audit | ${report.symbol} (${report.name})`,
          `Mint:            ${report.mint}`,
          `Verdict:         ${report.verdict} (Risk Score: ${report.riskScore}/100 - ${report.riskBand})`,
          `Fair Price:      ${report.referenceFairPriceUsd !== null ? `$${report.referenceFairPriceUsd}` : "N/A"} (${report.referenceFairPriceSource})`,
          `Top Pool Liq:    ${report.topPoolReserveUsd !== null ? `$${Math.round(report.topPoolReserveUsd).toLocaleString("en-US")}` : "N/A"}`,
          `Citations:       ${report.citations.length} verified receipts`,
          `Report SHA-256:  ${report.reportHashSha256}`,
          `Triggers:        ${report.triggers.length === 0 ? "None (all checks passed)" : report.triggers.map((t) => `[${t.severity}] ${t.code}`).join(", ")}`,
          `Attribution:     ${report.attribution}`,
        ].join("\n") + "\n",
      );
    }
    process.exitCode = report.verdict === "DENY" ? 2 : 0;
    return;
  }

  if (command === "verify-swap") {
    const rawMint = parseFlag(args, "--mint");
    const quotedRaw = parseFlag(args, "--quoted-price");
    const sizeRaw = parseFlag(args, "--trade-size");
    if (!rawMint || !quotedRaw || !sizeRaw) {
      throw new Error("verify-swap requires --mint, --quoted-price, and --trade-size.");
    }
    const mint = resolveMintAlias(rawMint);
    const quotedPriceUsd = Number(quotedRaw);
    const tradeSizeUsd = Number(sizeRaw);
    const snapshot = await client.getTokenMarketSnapshot(mint, { forceFixture: offline });
    const report = verifySwapQuote(snapshot, { mint, quotedPriceUsd, tradeSizeUsd }, policy);

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `GeckoGuard Swap Quote Check | ${report.symbol}`,
          `Verdict:         ${report.verdict} (Risk Score: ${report.riskScore}/100 - ${report.riskBand})`,
          `Quoted Price:    $${report.quotedPriceUsd} | Fair Price: $${report.referenceFairPriceUsd ?? "N/A"}`,
          `Divergence:      ${report.divergenceBps !== null ? `${report.divergenceBps} bps` : "N/A"}`,
          `Est. Impact:     ${report.estimatedPriceImpactBps !== null ? `${report.estimatedPriceImpactBps} bps` : "N/A"}`,
          `Report SHA-256:  ${report.reportHashSha256}`,
          `Triggers:        ${report.triggers.length === 0 ? "None" : report.triggers.map((t) => `[${t.severity}] ${t.code}: ${t.observedValue}`).join(" | ")}`,
          `Attribution:     ${report.attribution}`,
        ].join("\n") + "\n",
      );
    }
    process.exitCode = report.verdict === "DENY" ? 2 : 0;
    return;
  }

  if (command === "liquidity") {
    const rawMint = args[1] ?? parseFlag(args, "--mint");
    if (!rawMint) throw new Error("Missing token mint.");
    const sizesRaw = parseFlag(args, "--sizes");
    const sizes = sizesRaw ? sizesRaw.split(",").map((s) => Number(s.trim())) : undefined;
    const mint = resolveMintAlias(rawMint);
    const snapshot = await client.getTokenMarketSnapshot(mint, { forceFixture: offline });
    const report = checkPoolLiquidityDepth(snapshot, sizes, policy);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  if (command === "compare") {
    const rawMint = args[1] ?? parseFlag(args, "--mint");
    if (!rawMint) throw new Error("Missing token mint.");
    const mint = resolveMintAlias(rawMint);
    const snapshot = await client.getTokenMarketSnapshot(mint, { forceFixture: offline });
    const report = compareDexVsFairPrice(snapshot, policy);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  if (command === "memo") {
    const rawMint = args[1] ?? parseFlag(args, "--mint");
    if (!rawMint) throw new Error("Missing token mint.");
    const signer = parseFlag(args, "--signer");
    const mint = resolveMintAlias(rawMint);
    const snapshot = await client.getTokenMarketSnapshot(mint, { forceFixture: offline });
    const audit = auditTokenRisk(snapshot, policy);
    const memo = buildDevnetAttestationMemo(audit, signer);
    process.stdout.write(`${JSON.stringify(memo, null, 2)}\n`);
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help to see supported commands.`);
}

run().catch((err) => {
  process.stderr.write(`Error: ${redactSecrets(err instanceof Error ? err.message : String(err))}\n`);
  process.exit(1);
});
