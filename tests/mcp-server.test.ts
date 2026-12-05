import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CoinGeckoSolanaClient } from "../src/coingecko-client.js";
import { KNOWN_MINTS } from "../src/fixtures.js";
import { createGeckoGuardMcpServer } from "../src/mcp-server.js";
import { COINGECKO_ATTRIBUTION, SOLANA_MEMO_V2_PROGRAM_ID } from "../src/risk-engine.js";

async function createLinkedMcpClient(clientOptions?: ConstructorParameters<typeof CoinGeckoSolanaClient>[0]) {
  const cgClient = new CoinGeckoSolanaClient({ offlineOnly: true, ...clientOptions });
  const server = createGeckoGuardMcpServer({ client: cgClient });
  const client = new Client({ name: "geckoguard-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function parseToolJson<T = Record<string, unknown>>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  const textBlock = content.find((c) => c.type === "text");
  if (!textBlock?.text) {
    throw new Error("Expected JSON text block in MCP tool response");
  }
  return JSON.parse(textBlock.text) as T;
}

describe("GeckoGuard MCP JSON-RPC Server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it("registers all 5 expected Solana guardrail MCP tools", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const { tools } = await session.client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "audit_solana_token_risk",
      "build_devnet_attestation_memo",
      "check_pool_liquidity_depth",
      "compare_dex_vs_coingecko_fair_price",
      "verify_solana_swap_quote",
    ]);
  });

  it("exposes default policy via MCP resource geckoguard://policy/default", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const resources = await session.client.listResources();
    expect(resources.resources.some((r) => r.uri === "geckoguard://policy/default")).toBe(true);

    const read = await session.client.readResource({ uri: "geckoguard://policy/default" });
    const parsed = JSON.parse((read.contents[0] as { text: string }).text) as Record<string, unknown>;
    expect(parsed.attribution).toBe(COINGECKO_ATTRIBUTION);
    expect(parsed.apiTier).toBe("public");
  });

  it("executes verify_solana_swap_quote and returns ALLOW for clean SOL trade", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "verify_solana_swap_quote",
      arguments: {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: 57.12,
        tradeSizeUsd: 10_000,
        side: "buy",
      },
    });
    expect(res.isError).toBeFalsy();
    const data = parseToolJson<{ verdict: string; riskScore: number; citations: unknown[]; attribution: string }>(res);
    expect(data.verdict).toBe("ALLOW");
    expect(data.riskScore).toBe(0);
    expect(data.citations.length).toBe(2);
    expect(data.attribution).toBe(COINGECKO_ATTRIBUTION);
  });

  it("executes verify_solana_swap_quote and blocks spoofed JUP quote over MCP", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "verify_solana_swap_quote",
      arguments: {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: 0.215,
        tradeSizeUsd: 15_000,
      },
    });
    const data = parseToolJson<{ verdict: string; triggers: Array<{ code: string }> }>(res);
    expect(data.verdict).toBe("DENY");
    expect(data.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_BLOCKED");
  });

  it("executes audit_solana_token_risk and blocks thin-pool rug drill", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "audit_solana_token_risk",
      arguments: { mint: KNOWN_MINTS.RUG_DRILL },
    });
    const data = parseToolJson<{ verdict: string; riskBand: string; triggers: Array<{ code: string }> }>(res);
    expect(data.verdict).toBe("DENY");
    expect(data.riskBand).toBe("CRITICAL");
    expect(data.triggers.map((t) => t.code)).toContain("THIN_LIQUIDITY_BLOCKED");
  });

  it("executes check_pool_liquidity_depth with custom clip sizes", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "check_pool_liquidity_depth",
      arguments: {
        mint: KNOWN_MINTS.WIF,
        tradeSizesUsd: [2_500, 25_000, 200_000],
      },
    });
    const data = parseToolJson<{ tiers: Array<{ tradeSizeUsd: number; verdict: string }>; poolCount: number }>(res);
    expect(data.poolCount).toBe(2);
    expect(data.tiers).toHaveLength(3);
    expect(data.tiers[0].verdict).toBe("ALLOW");
    expect(data.tiers[2].verdict).toBe("DENY");
  });

  it("executes compare_dex_vs_coingecko_fair_price for BONK", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "compare_dex_vs_coingecko_fair_price",
      arguments: { mint: KNOWN_MINTS.BONK },
    });
    const data = parseToolJson<{ overallStatus: string; venues: unknown[]; coingeckoFairPriceUsd: number }>(res);
    expect(data.overallStatus).toBe("ALIGNED");
    expect(data.venues).toHaveLength(2);
    expect(data.coingeckoFairPriceUsd).toBeCloseTo(0.000001742, 9);
  });

  it("executes build_devnet_attestation_memo and produces valid SPL Memo v2 payload", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "build_devnet_attestation_memo",
      arguments: {
        mint: KNOWN_MINTS.JUP,
        quotedPriceUsd: 0.1856,
        tradeSizeUsd: 5_000,
        signerPubkey: KNOWN_MINTS.SOL,
      },
    });
    const data = parseToolJson<{
      memo: { memoProgramId: string; withinLimit: boolean; byteLength: number; verdict: string };
      auditSummary: { verdict: string; citationCount: number };
    }>(res);
    expect(data.memo.memoProgramId).toBe(SOLANA_MEMO_V2_PROGRAM_ID);
    expect(data.memo.withinLimit).toBe(true);
    expect(data.memo.byteLength).toBeLessThanOrEqual(566);
    expect(data.auditSummary.verdict).toBe("ALLOW");
    expect(data.auditSummary.citationCount).toBe(2);
  });

  it("supports policyOverrides in MCP tool calls", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    // Tighten block divergence to 10 bps so a +40 bps quote is blocked.
    const res = await session.client.callTool({
      name: "verify_solana_swap_quote",
      arguments: {
        mint: KNOWN_MINTS.SOL,
        quotedPriceUsd: 57.32,
        tradeSizeUsd: 5_000,
        policyOverrides: { maxDivergenceBlockBps: 10 },
      },
    });
    const data = parseToolJson<{ verdict: string; triggers: Array<{ code: string }> }>(res);
    expect(data.verdict).toBe("DENY");
    expect(data.triggers.map((t) => t.code)).toContain("BPS_DIVERGENCE_BLOCKED");
  });

  it("rejects invalid Solana mints via MCP Zod input validation", async () => {
    const session = await createLinkedMcpClient();
    closers.push(session.close);

    const res = await session.client.callTool({
      name: "audit_solana_token_risk",
      arguments: { mint: "0xInvalidEthAddress" },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
    expect(text).toContain("Must be a valid 32-byte Base58 Solana mint address");
  });

  it("redacts secrets if underlying client throws unexpectedly", async () => {
    const brokenClient = {
      getTier: () => "pro",
      getTokenMarketSnapshot: async () => {
        throw new Error("Auth failed with key CG-SuperSecretLeak123456");
      },
    } as unknown as CoinGeckoSolanaClient;

    const server = createGeckoGuardMcpServer({ client: brokenClient });
    const client = new Client({ name: "err-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    closers.push(async () => {
      await client.close();
      await server.close();
    });

    const res = await client.callTool({
      name: "verify_solana_swap_quote",
      arguments: { mint: KNOWN_MINTS.JUP, quotedPriceUsd: 0.18, tradeSizeUsd: 5_000 },
    });
    expect(res.isError).toBe(true);
    const body = parseToolJson<{ error: string; verdict: string }>(res);
    expect(body.verdict).toBe("DENY");
    expect(body.error).not.toContain("CG-SuperSecretLeak123456");
    expect(body.error).toContain("[REDACTED_CG_KEY]");
  });
});
