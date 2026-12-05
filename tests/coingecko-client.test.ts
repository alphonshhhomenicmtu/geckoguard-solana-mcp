import { describe, expect, it, vi } from "vitest";
import { CoinGeckoSolanaClient, createClientFromEnv } from "../src/coingecko-client.js";
import { KNOWN_MINTS } from "../src/fixtures.js";

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function sampleJupOnchainPayload() {
  return {
    data: {
      id: `solana_${KNOWN_MINTS.JUP}`,
      type: "token",
      attributes: {
        address: KNOWN_MINTS.JUP,
        name: "Jupiter",
        symbol: "JUP",
        decimals: 6,
        coingecko_coin_id: "jupiter-exchange-solana",
        price_usd: "0.186214",
        fdv_usd: "1277708965.97",
        total_reserve_in_usd: "3112425.70",
        volume_usd: { h24: "11037546.51" },
      },
    },
    included: [
      {
        id: "solana_C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
        type: "pool",
        attributes: {
          address: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
          name: "JUP / SOL",
          token_price_usd: "0.186214",
          reserve_in_usd: "1306580",
          volume_usd: { h24: "4020525" },
          price_change_percentage: { m5: "-0.04", h1: "-0.61", h24: "-18.95" },
          transactions: { h24: { buys: 1592, sells: 1546, buyers: 241, sellers: 224, unique_traders: 370 } },
          pool_created_at: "2024-03-19T03:11:43Z",
        },
        relationships: { dex: { data: { id: "meteora", type: "dex" } } },
      },
    ],
  };
}

function sampleJupSpotPayload() {
  return {
    [KNOWN_MINTS.JUP]: {
      usd: 0.185411,
      usd_market_cap: 615446472.18,
      usd_24h_vol: 62051225.96,
      usd_24h_change: -18.85,
      last_updated_at: 1796467564,
    },
  };
}

describe("CoinGeckoSolanaClient", () => {
  it("fetches CoinGecko public spot + GeckoTerminal onchain with zero API key and builds SHA-256 citations", async () => {
    const calls: Array<{ url: string; headers: HeadersInit | undefined }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: init?.headers });
      if (url.includes("api.coingecko.com")) {
        return makeJsonResponse(sampleJupSpotPayload());
      }
      return makeJsonResponse(sampleJupOnchainPayload());
    };

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      allowFixtureFallback: false,
    });

    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(client.getTier()).toBe("public");
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toContain("https://api.coingecko.com/api/v3/simple/token_price/solana");
    expect(calls[1].url).toContain("https://api.geckoterminal.com/api/v2/networks/solana/tokens/");
    expect(JSON.stringify(calls[0].headers)).not.toContain("x-cg-pro-api-key");

    expect(snap.symbol).toBe("JUP");
    expect(snap.coingeckoFairPriceUsd).toBeCloseTo(0.185411, 6);
    expect(snap.dexTopPoolPriceUsd).toBeCloseTo(0.186214, 6);
    expect(snap.topPools).toHaveLength(1);
    expect(snap.topPools[0].dexId).toBe("meteora");
    expect(snap.citations).toHaveLength(2);
    expect(snap.citations[0].payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snap.citations[1].payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(snap.origins).toEqual(expect.arrayContaining(["live-coingecko", "live-geckoterminal"]));
  });

  it("routes Wrapped SOL spot query to /simple/price?ids=solana", async () => {
    const urls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("/simple/price?ids=solana")) {
        return makeJsonResponse({
          solana: { usd: 57.09, usd_market_cap: 33807951039, usd_24h_vol: 9974686889, usd_24h_change: -15.26 },
        });
      }
      return makeJsonResponse({
        data: {
          id: `solana_${KNOWN_MINTS.SOL}`,
          type: "token",
          attributes: {
            address: KNOWN_MINTS.SOL,
            name: "Wrapped SOL",
            symbol: "SOL",
            price_usd: "57.12",
            total_reserve_in_usd: "84210000",
          },
        },
        included: [],
      });
    };

    const client = new CoinGeckoSolanaClient({ fetchImpl: fetchMock, allowFixtureFallback: false });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.SOL);
    expect(urls[0]).toContain("/simple/price?ids=solana");
    expect(snap.coingeckoFairPriceUsd).toBe(57.09);
    expect(snap.symbol).toBe("SOL");
  });

  it("upgrades automatically to CoinGecko Analyst/Pro endpoints & fetches /info when COINGECKO_API_KEY is set", async () => {
    const mockProValue = ["CG", "mockpro", "000000000000"].join("-");
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (url.includes("/simple/token_price/")) {
        return makeJsonResponse(sampleJupSpotPayload());
      }
      if (url.endsWith("/info")) {
        return makeJsonResponse({
          data: {
            attributes: {
              gt_score: 89.61,
              gt_score_details: { pool: 85.7, transaction: 100 },
              mint_authority: "no",
              freeze_authority: "no",
              holders: { distribution_percentage: { top_10: "14.2" } },
            },
          },
        });
      }
      return makeJsonResponse(sampleJupOnchainPayload());
    };

    const client = createClientFromEnv(
      { COINGECKO_API_KEY: mockProValue, COINGECKO_API_TIER: "pro" },
      { fetchImpl: fetchMock, allowFixtureFallback: false },
    );

    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(client.getTier()).toBe("pro");
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.url.startsWith("https://pro-api.coingecko.com/api/v3"))).toBe(true);
    expect(calls.every((c) => c.headers["x-cg-pro-api-key"] === mockProValue)).toBe(true);

    expect(snap.gtScore).toBeCloseTo(89.61, 2);
    expect(snap.mintAuthorityRevoked).toBe(true);
    expect(snap.freezeAuthorityRevoked).toBe(true);
    expect(snap.topHolderConcentrationPct).toBeCloseTo(14.2, 1);
    expect(snap.citations).toHaveLength(3);
    // API key must NEVER appear anywhere in returned snapshot or citations
    expect(JSON.stringify(snap)).not.toContain(mockProValue);
  });

  it("sends x-cg-demo-api-key only to CoinGecko spot in demo tier", async () => {
    const mockDemoValue = ["CG", "mockdemo", "000000000000"].join("-");
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      return url.includes("api.coingecko.com")
        ? makeJsonResponse(sampleJupSpotPayload())
        : makeJsonResponse(sampleJupOnchainPayload());
    };

    const client = new CoinGeckoSolanaClient({
      apiKey: mockDemoValue,
      apiTier: "demo",
      fetchImpl: fetchMock,
      allowFixtureFallback: false,
    });
    await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    const cgCall = calls.find((c) => c.url.includes("api.coingecko.com"))!;
    const gtCall = calls.find((c) => c.url.includes("api.geckoterminal.com"))!;
    expect(cgCall.headers["x-cg-demo-api-key"]).toBe(mockDemoValue);
    expect(gtCall.headers["x-cg-demo-api-key"]).toBeUndefined();
  });

  it("retries HTTP 429 responses with exponential backoff and succeeds", async () => {
    let attempts = 0;
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.coingecko.com")) {
        attempts += 1;
        if (attempts === 1) {
          return makeJsonResponse({ status: { error_code: 429 } }, 429, { "retry-after": "0" });
        }
        return makeJsonResponse(sampleJupSpotPayload());
      }
      return makeJsonResponse(sampleJupOnchainPayload());
    };

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      maxRetries: 2,
      baseBackoffMs: 10,
      allowFixtureFallback: false,
    });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(attempts).toBe(2);
    expect(snap.coingeckoFairPriceUsd).toBeCloseTo(0.185411, 6);
  });

  it("handles malformed JSON from upstream safely without throwing unhandled errors", async () => {
    const fetchMock: typeof fetch = async () =>
      new Response("<html>502 Bad Gateway</html>", { status: 200 });

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      maxRetries: 0,
      allowFixtureFallback: false,
    });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(snap.coingeckoFairPriceUsd).toBeNull();
    expect(snap.dexTopPoolPriceUsd).toBeNull();
    expect(snap.topPools).toHaveLength(0);
    expect(snap.warnings.length).toBeGreaterThan(0);
  });

  it("handles network exceptions safely and redacts any embedded secret", async () => {
    const fetchMock: typeof fetch = async () => {
      throw new Error("ECONNRESET using key CG-LeakTestSecret99999");
    };

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      maxRetries: 0,
      allowFixtureFallback: false,
    });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(snap.coingeckoFairPriceUsd).toBeNull();
    expect(snap.warnings.join(" ")).not.toContain("CG-LeakTestSecret99999");
    expect(snap.warnings.join(" ")).toContain("[REDACTED_CG_KEY]");
  });

  it("serves repeated calls from TTL cache and deduplicates concurrent in-flight requests", async () => {
    let fetchCount = 0;
    let fakeNow = 1_700_000_000_000;
    const fetchMock: typeof fetch = async (input) => {
      fetchCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return String(input).includes("api.coingecko.com")
        ? makeJsonResponse(sampleJupSpotPayload())
        : makeJsonResponse(sampleJupOnchainPayload());
    };

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      cacheTtlMs: 30_000,
      allowFixtureFallback: false,
      now: () => fakeNow,
    });

    // Two concurrent calls should coalesce into a single 2-endpoint pair.
    const [a, b] = await Promise.all([
      client.getTokenMarketSnapshot(KNOWN_MINTS.JUP),
      client.getTokenMarketSnapshot(KNOWN_MINTS.JUP),
    ]);
    expect(fetchCount).toBe(2);
    expect(a.coingeckoFairPriceUsd).toBe(b.coingeckoFairPriceUsd);

    // Subsequent call within TTL returns cached snapshot.
    const c = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(fetchCount).toBe(2);
    expect(c.origins).toContain("cached");

    // Advance past TTL -> re-fetches.
    fakeNow += 35_000;
    await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(fetchCount).toBe(4);
  });

  it("merges live CoinGecko spot price with deterministic pool fallback on GeckoTerminal 429 when fallback enabled", async () => {
    const fetchMock: typeof fetch = async (input) => {
      if (String(input).includes("api.coingecko.com")) {
        return makeJsonResponse(sampleJupSpotPayload());
      }
      return makeJsonResponse({ status: { error_code: 429 } }, 429);
    };

    const client = new CoinGeckoSolanaClient({
      fetchImpl: fetchMock,
      maxRetries: 0,
      allowFixtureFallback: true,
    });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.JUP);
    expect(snap.coingeckoFairPriceUsd).toBeCloseTo(0.185411, 6);
    expect(snap.topPools.length).toBeGreaterThan(0);
    expect(snap.origins).toEqual(expect.arrayContaining(["live-coingecko", "offline-fixture"]));
    expect(snap.warnings.some((w) => w.includes("LIVE"))).toBe(true);
  });

  it("returns deterministic offline fixtures immediately in offlineOnly mode without invoking fetch", async () => {
    const fetchSpy = vi.fn();
    const client = new CoinGeckoSolanaClient({
      offlineOnly: true,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const snap = await client.getTokenMarketSnapshot(KNOWN_MINTS.BONK);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(snap.symbol).toBe("BONK");
    expect(snap.origins).toEqual(["offline-fixture"]);
    expect(snap.citations.length).toBeGreaterThan(0);
  });

  it("returns empty fail-closed snapshot in offlineOnly mode for an unknown valid Solana mint", async () => {
    const client = new CoinGeckoSolanaClient({ offlineOnly: true });
    const unknownMint = "11111111111111111111111111111111";
    const snap = await client.getTokenMarketSnapshot(unknownMint);
    expect(snap.coingeckoFairPriceUsd).toBeNull();
    expect(snap.topPools).toHaveLength(0);
  });

  it("rejects invalid Solana mint addresses before making any network calls", async () => {
    const fetchSpy = vi.fn();
    const client = new CoinGeckoSolanaClient({ fetchImpl: fetchSpy as unknown as typeof fetch });
    await expect(client.getTokenMarketSnapshot("not-a-solana-mint")).rejects.toThrow(/Invalid Solana mint/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
