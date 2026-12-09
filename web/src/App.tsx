import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileCode2,
  KeyRound,
  Layers,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Wallet,
  Zap,
} from "lucide-react";
import { CoinGeckoSolanaClient } from "@core/coingecko-client.js";
import { CONSOLE_PRESETS, KNOWN_MINTS, type PresetScenario } from "@core/fixtures.js";
import {
  buildDevnetAttestationMemo,
  checkPoolLiquidityDepth,
  compareDexVsFairPrice,
  DEFAULT_RISK_POLICY,
  verifyReportIntegrity,
  verifySwapQuote,
} from "@core/risk-engine.js";
import type {
  ApiTier,
  DevnetAttestationMemo,
  FairPriceComparisonReport,
  LiquidityDepthReport,
  RiskAuditReport,
  TokenMarketSnapshot,
} from "@core/types.js";
import { isValidSolanaAddress, redactSecrets } from "@core/validation.js";
import {
  connectSolanaWallet,
  detectAvailableWallets,
  fetchDevnetBalanceSol,
  submitDevnetMemoAttestation,
  type SolanaBrowserProvider,
  type WalletBrand,
} from "./solana-wallet.js";

type DeskTab = "rules" | "pools" | "citations" | "attestation";

function formatUsdPrice(price: number | null): string {
  if (price === null || !Number.isFinite(price)) return "N/A";
  if (price >= 100) return `$${price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (price >= 1) return `$${price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
  if (price >= 0.01) return `$${price.toFixed(6)}`;
  return `$${price.toFixed(9)}`;
}

function formatCompactUsd(amount: number | null): string {
  if (amount === null || !Number.isFinite(amount)) return "N/A";
  if (amount >= 1_000_000_000) return `$${(amount / 1_000_000_000).toFixed(2)}B`;
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}M`;
  if (amount >= 1_000) return `$${(amount / 1_000).toFixed(1)}K`;
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

function shortenAddress(address: string, head = 6, tail = 5): string {
  if (address.length <= head + tail + 3) return address;
  return `${address.slice(0, head)}...${address.slice(-tail)}`;
}

function getOriginBadge(snapshot: TokenMarketSnapshot): { label: string; isLive: boolean } {
  const hasPro = snapshot.origins.includes("live-coingecko-pro");
  const hasSpot = snapshot.origins.includes("live-coingecko");
  const hasGt = snapshot.origins.includes("live-geckoterminal");
  const hasFallback = snapshot.origins.includes("offline-fixture");

  if (hasPro && !hasFallback) return { label: "LIVE COINGECKO PRO ONCHAIN", isLive: true };
  if (hasSpot && hasGt && !hasFallback) return { label: "LIVE COINGECKO + GECKOTERMINAL", isLive: true };
  if (hasSpot && hasFallback) return { label: "LIVE COINGECKO SPOT + FALLBACK POOLS", isLive: true };
  if (hasGt && !hasFallback) return { label: "LIVE GECKOTERMINAL ONCHAIN", isLive: true };
  if (hasFallback) return { label: "DETERMINISTIC FALLBACK SNAPSHOT", isLive: false };
  return { label: "UNVERIFIED / FAIL-CLOSED", isLive: false };
}

function RiskGauge({ score, verdict }: { score: number; verdict: RiskAuditReport["verdict"] }) {
  const radius = 34;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(0, Math.min(100, score));
  const strokeDashoffset = circumference - (clamped / 100) * circumference;
  const strokeColor =
    verdict === "DENY" ? "#f43f5e" : verdict === "WARN" ? "#f59e0b" : "#34d399";

  return (
    <svg width="86" height="86" viewBox="0 0 86 86" aria-label={`Risk score ${clamped} out of 100`}>
      <circle
        cx="43"
        cy="43"
        r={radius}
        fill="none"
        stroke="rgba(148, 163, 184, 0.16)"
        strokeWidth="7"
      />
      <circle
        cx="43"
        cy="43"
        r={radius}
        fill="none"
        stroke={strokeColor}
        strokeWidth="7"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={strokeDashoffset}
        transform="rotate(-90 43 43)"
      />
      <text
        x="43"
        y="40"
        textAnchor="middle"
        fill="#f3f6fa"
        fontSize="18"
        fontWeight="700"
        fontFamily="JetBrains Mono, monospace"
      >
        {clamped}
      </text>
      <text
        x="43"
        y="55"
        textAnchor="middle"
        fill="#6f7f94"
        fontSize="9"
        fontFamily="JetBrains Mono, monospace"
      >
        / 100
      </text>
    </svg>
  );
}

export default function App() {
  const [activePresetId, setActivePresetId] = useState<string>("jup-live");
  const [mintInput, setMintInput] = useState<string>(KNOWN_MINTS.JUP);
  const [quotedPriceInput, setQuotedPriceInput] = useState<string>("");
  const [tradeSizeInput, setTradeSizeInput] = useState<string>("5000");
  const [activeTab, setActiveTab] = useState<DeskTab>("rules");

  // Optional session-only CoinGecko API key (kept strictly in memory, never saved to storage).
  const [showKeyDrawer, setShowKeyDrawer] = useState(false);
  const [sessionApiKey, setSessionApiKey] = useState("");
  const [sessionApiTier, setSessionApiTier] = useState<ApiTier>("public");

  // Evaluation state
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<TokenMarketSnapshot | null>(null);
  const [report, setReport] = useState<RiskAuditReport | null>(null);
  const [depthReport, setDepthReport] = useState<LiquidityDepthReport | null>(null);
  const [fairReport, setFairReport] = useState<FairPriceComparisonReport | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Solana wallet & Devnet attestation state
  const [walletBrand, setWalletBrand] = useState<WalletBrand | null>(null);
  const [walletProvider, setWalletProvider] = useState<SolanaBrowserProvider | null>(null);
  const [walletPubkey, setWalletPubkey] = useState<string | null>(null);
  const [devnetBalanceSol, setDevnetBalanceSol] = useState<number | null>(null);
  const [walletNotice, setWalletNotice] = useState<string | null>(null);
  const [txPending, setTxPending] = useState(false);
  const [txResult, setTxResult] = useState<{ signature: string; explorerUrl: string } | null>(null);
  const [integrityCheck, setIntegrityCheck] = useState<{
    mode: "clean" | "tampered";
    valid: boolean;
    expectedHash: string;
    actualHash: string;
  } | null>(null);

  const availableWallets = useMemo(() => detectAvailableWallets(), []);
  const clientRef = useRef<CoinGeckoSolanaClient | null>(null);

  const getClient = useCallback(() => {
    const tier: ApiTier = sessionApiKey.trim() ? sessionApiTier : "public";
    if (
      !clientRef.current ||
      clientRef.current.getTier() !== tier
    ) {
      clientRef.current = new CoinGeckoSolanaClient({
        apiKey: sessionApiKey.trim() || undefined,
        apiTier: tier,
        allowFixtureFallback: true,
        includeExtendedInfo: tier === "pro",
        timeoutMs: 7500,
        maxRetries: 0,
        baseBackoffMs: 1200,
      });
    }
    return clientRef.current;
  }, [sessionApiKey, sessionApiTier]);

  const computeReportsFromSnapshot = useCallback(
    (snap: TokenMarketSnapshot, quotedPriceUsd: number, tradeSizeUsd: number) => {
      const swapReport = verifySwapQuote(
        snap,
        {
          mint: snap.mint,
          quotedPriceUsd,
          tradeSizeUsd,
          side: "buy",
          quoteTimestampIso: new Date().toISOString(),
        },
        DEFAULT_RISK_POLICY,
      );
      const liquidity = checkPoolLiquidityDepth(
        snap,
        [1_000, 10_000, 50_000, 250_000],
        DEFAULT_RISK_POLICY,
      );
      const comparison = compareDexVsFairPrice(snap, DEFAULT_RISK_POLICY);

      setSnapshot(snap);
      setReport(swapReport);
      setDepthReport(liquidity);
      setFairReport(comparison);
      setTxResult(null);
      setIntegrityCheck(null);
    },
    [],
  );

  const runEvaluation = useCallback(
    async (opts: {
      mint: string;
      tradeSizeUsd: number;
      quotedPriceOverride?: number;
      quotedPriceMultiplier?: number;
      forceFixture?: boolean;
      bypassCache?: boolean;
    }) => {
      const cleanedMint = opts.mint.trim();
      if (!isValidSolanaAddress(cleanedMint)) {
        setErrorMsg("Enter a valid 32-byte Base58 Solana token mint address.");
        return;
      }
      if (!Number.isFinite(opts.tradeSizeUsd) || opts.tradeSizeUsd <= 0) {
        setErrorMsg("Trade notional size must be a positive USD amount.");
        return;
      }

      setLoading(true);
      setErrorMsg(null);
      try {
        const client = getClient();
        const snap = await client.getTokenMarketSnapshot(cleanedMint, {
          forceFixture: opts.forceFixture,
          bypassCache: opts.bypassCache,
        });

        const basePrice = snap.coingeckoFairPriceUsd ?? snap.dexTopPoolPriceUsd ?? snap.dexVwapPriceUsd;
        let finalQuotedPrice = opts.quotedPriceOverride;
        if (finalQuotedPrice === undefined || !Number.isFinite(finalQuotedPrice) || finalQuotedPrice <= 0) {
          if (basePrice !== null && basePrice > 0) {
            const mult = opts.quotedPriceMultiplier ?? 1.0015;
            finalQuotedPrice = Number((basePrice * mult).toPrecision(7));
          } else {
            finalQuotedPrice = 1;
          }
        }

        setQuotedPriceInput(String(finalQuotedPrice));
        computeReportsFromSnapshot(snap, finalQuotedPrice, opts.tradeSizeUsd);
      } catch (err) {
        setErrorMsg(redactSecrets(err instanceof Error ? err.message : String(err)));
      } finally {
        setLoading(false);
      }
    },
    [computeReportsFromSnapshot, getClient],
  );

  useEffect(() => {
    const initial = CONSOLE_PRESETS.find((p) => p.id === "jup-live")!;
    void runEvaluation({
      mint: initial.mint,
      tradeSizeUsd: initial.suggestedTradeSizeUsd,
      quotedPriceMultiplier: initial.suggestedQuotedPriceMultiplier,
    });
  }, [runEvaluation]);

  const handleSelectPreset = (preset: PresetScenario) => {
    setActivePresetId(preset.id);
    setMintInput(preset.mint);
    setTradeSizeInput(String(preset.suggestedTradeSizeUsd));
    void runEvaluation({
      mint: preset.mint,
      tradeSizeUsd: preset.suggestedTradeSizeUsd,
      quotedPriceMultiplier: preset.suggestedQuotedPriceMultiplier,
      forceFixture: preset.forceFixture,
    });
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const tradeSizeUsd = Number(tradeSizeInput);
    const parsedQuote = quotedPriceInput.trim() ? Number(quotedPriceInput) : undefined;
    const isSameMint = snapshot && snapshot.mint === mintInput.trim();
    if (isSameMint && parsedQuote !== undefined && Number.isFinite(parsedQuote) && parsedQuote > 0) {
      computeReportsFromSnapshot(snapshot, parsedQuote, tradeSizeUsd);
      return;
    }
    setActivePresetId("custom");
    void runEvaluation({
      mint: mintInput,
      tradeSizeUsd,
      quotedPriceOverride: isSameMint ? parsedQuote : undefined,
    });
  };

  const applyQuoteShift = (multiplier: number) => {
    if (!snapshot) return;
    const refPrice = snapshot.coingeckoFairPriceUsd ?? snapshot.dexTopPoolPriceUsd;
    if (!refPrice) return;
    const nextQuote = Number((refPrice * multiplier).toPrecision(7));
    const size = Number(tradeSizeInput) || 5_000;
    setQuotedPriceInput(String(nextQuote));
    computeReportsFromSnapshot(snapshot, nextQuote, size);
  };

  const applyTradeSize = (size: number) => {
    setTradeSizeInput(String(size));
    if (!snapshot) return;
    const quote = Number(quotedPriceInput) || snapshot.coingeckoFairPriceUsd || snapshot.dexTopPoolPriceUsd || 1;
    computeReportsFromSnapshot(snapshot, quote, size);
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // Ignore clipboard permission denials in headless browsers.
    }
  };

  const handleWalletConnect = async (brand: WalletBrand) => {
    setWalletNotice(null);
    try {
      const connected = await connectSolanaWallet(brand);
      setWalletBrand(connected.brand);
      setWalletProvider(connected.provider);
      setWalletPubkey(connected.publicKey);
      const bal = await fetchDevnetBalanceSol(connected.publicKey);
      setDevnetBalanceSol(bal);
    } catch (err) {
      setWalletNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleWalletDisconnect = async () => {
    try {
      await walletProvider?.disconnect();
    } catch {
      // Best-effort disconnect
    }
    setWalletBrand(null);
    setWalletProvider(null);
    setWalletPubkey(null);
    setDevnetBalanceSol(null);
    setTxResult(null);
  };

  const attestationMemo: DevnetAttestationMemo | null = useMemo(() => {
    if (!report) return null;
    return buildDevnetAttestationMemo(report, walletPubkey ?? undefined);
  }, [report, walletPubkey]);

  const handleAnchorOnDevnet = async () => {
    if (!walletProvider || !walletPubkey || !attestationMemo) return;
    setTxPending(true);
    setWalletNotice(null);
    try {
      const res = await submitDevnetMemoAttestation(
        walletProvider,
        walletPubkey,
        attestationMemo.memoText,
      );
      setTxResult({ signature: res.signature, explorerUrl: res.explorerUrl });
      const bal = await fetchDevnetBalanceSol(walletPubkey);
      setDevnetBalanceSol(bal);
    } catch (err) {
      setWalletNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setTxPending(false);
    }
  };

  const mcpPreviewPayload = useMemo(() => {
    if (!report) return "";
    return JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "verify_solana_swap_quote",
          arguments: {
            mint: report.mint,
            quotedPriceUsd: report.quotedPriceUsd,
            tradeSizeUsd: report.tradeSizeUsd,
            side: "buy",
          },
        },
        result: {
          verdict: report.verdict,
          riskScore: report.riskScore,
          riskBand: report.riskBand,
          referenceFairPriceUsd: report.referenceFairPriceUsd,
          divergenceBps: report.divergenceBps,
          estimatedPriceImpactBps: report.estimatedPriceImpactBps,
          triggers: report.triggers.map((t) => ({
            code: t.code,
            severity: t.severity,
            observedValue: t.observedValue,
            thresholdValue: t.thresholdValue,
            citationIds: t.citationIds,
          })),
          reportHashSha256: report.reportHashSha256,
          citations: report.citations,
          attribution: report.attribution,
        },
      },
      null,
      2,
    );
  }, [report]);

  const originBadge = snapshot ? getOriginBadge(snapshot) : null;

  return (
    <div className="app-shell">
      {/* Top Navigation */}
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-mark" aria-hidden="true">
            <ShieldCheck size={22} />
          </div>
          <div>
            <h1 className="brand-title">
              GECKOGUARD MCP <span className="brand-tag">Solana Pre-Trade Guardrail</span>
            </h1>
            <p className="brand-sub">
              Grounded swap-quote verification, thin-pool rug defense, and SHA-256 CoinGecko citation receipts
            </p>
          </div>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setShowKeyDrawer((prev) => !prev)}
          >
            <KeyRound size={14} />
            <span className={sessionApiKey.trim() ? "status-dot-gold status-dot" : "status-dot"} />
            {sessionApiKey.trim() ? `Tier: ${sessionApiTier.toUpperCase()}` : "Public Zero-Key Mode"}
          </button>

          {walletPubkey ? (
            <button type="button" className="btn btn-emerald" onClick={handleWalletDisconnect}>
              <Wallet size={14} />
              {shortenAddress(walletPubkey, 4, 4)}
              {devnetBalanceSol !== null ? ` (${devnetBalanceSol.toFixed(2)} SOL)` : ""}
            </button>
          ) : (
            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                className="btn"
                onClick={() => void handleWalletConnect("phantom")}
                title={availableWallets.phantom ? "Connect Phantom Wallet" : "Connect Phantom (Devnet)"}
              >
                <Wallet size={14} />
                Phantom
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => void handleWalletConnect("solflare")}
                title={availableWallets.solflare ? "Connect Solflare Wallet" : "Connect Solflare (Devnet)"}
              >
                Solflare
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Optional Session-Only API Key Drawer */}
      {showKeyDrawer && (
        <section className="key-drawer" aria-label="Optional CoinGecko API Tier">
          <div className="key-drawer-note">
            <strong>Zero-key out of the box:</strong> GeckoGuard runs live against CoinGecko Public API &amp;
            GeckoTerminal Solana endpoints without any key. To test higher rate limits or CoinGecko Analyst/Pro
            onchain endpoints, enter a temporary key here. It stays strictly in React memory and is never saved to
            localStorage or git.
          </div>
          <div className="field" style={{ minWidth: "150px" }}>
            <label htmlFor="cg-tier">API Tier</label>
            <select
              id="cg-tier"
              className="select"
              value={sessionApiTier}
              onChange={(e) => {
                setSessionApiTier(e.target.value as ApiTier);
                clientRef.current = null;
              }}
            >
              <option value="public">Public (Zero-Key)</option>
              <option value="demo">Demo Key</option>
              <option value="pro">Analyst / Pro Key</option>
            </select>
          </div>
          <div className="field" style={{ minWidth: "240px", flex: "0 1 300px" }}>
            <label htmlFor="cg-key">Session-Only API Key (Optional)</label>
            <input
              id="cg-key"
              type="password"
              className="input"
              placeholder="CG-... (memory only)"
              value={sessionApiKey}
              onChange={(e) => {
                setSessionApiKey(e.target.value);
                clientRef.current = null;
                if (e.target.value.trim() && sessionApiTier === "public") {
                  setSessionApiTier("pro");
                }
              }}
            />
          </div>
          <button
            type="button"
            className="btn btn-gold"
            onClick={() => {
              clientRef.current = null;
              setShowKeyDrawer(false);
              void runEvaluation({
                mint: mintInput,
                tradeSizeUsd: Number(tradeSizeInput) || 5_000,
                bypassCache: true,
              });
            }}
          >
            Apply &amp; Re-Fetch
          </button>
        </section>
      )}

      {walletNotice && (
        <div className="alert-banner">
          <span>{walletNotice}</span>
          <button type="button" className="btn btn-xs btn-ghost" onClick={() => setWalletNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {/* Presets & Swap Ticket */}
      <section className="control-panel">
        <div className="preset-strip">
          <span className="preset-label">Live Solana Presets &amp; Drills</span>
          {CONSOLE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`preset-pill ${preset.isAdversarial ? "adversarial" : ""} ${
                activePresetId === preset.id ? "active" : ""
              }`}
              onClick={() => handleSelectPreset(preset)}
            >
              {preset.isAdversarial && <Zap size={12} />}
              <span>{preset.label}</span>
              <span className="preset-badge">{preset.badge}</span>
            </button>
          ))}
        </div>

        <form className="ticket-grid" onSubmit={handleFormSubmit}>
          <div className="field">
            <div className="field-head">
              <label htmlFor="mint-input">Solana Token Mint (Base58)</label>
              <span style={{ fontSize: "11px", color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                Any SPL Mint
              </span>
            </div>
            <input
              id="mint-input"
              className="input"
              value={mintInput}
              onChange={(e) => setMintInput(e.target.value)}
              placeholder="Paste any Solana mint address..."
              spellCheck={false}
            />
          </div>

          <div className="field">
            <div className="field-head">
              <label htmlFor="quote-input">DEX Quote ($)</label>
              <div className="field-quick">
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => applyQuoteShift(1.001)}
                >
                  Fair
                </button>
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  onClick={() => applyQuoteShift(1.065)}
                  style={{ color: "#fda4af", borderColor: "rgba(244,63,94,0.35)" }}
                >
                  +6.5% Spoof
                </button>
              </div>
            </div>
            <input
              id="quote-input"
              className="input"
              value={quotedPriceInput}
              onChange={(e) => setQuotedPriceInput(e.target.value)}
              placeholder="Auto-filled from DEX"
              inputMode="decimal"
            />
          </div>

          <div className="field">
            <div className="field-head">
              <label htmlFor="size-input">Trade Size ($)</label>
              <div className="field-quick">
                {[5_000, 50_000, 250_000].map((size) => (
                  <button
                    key={size}
                    type="button"
                    className="btn btn-xs btn-ghost"
                    onClick={() => applyTradeSize(size)}
                  >
                    ${size >= 1000 ? `${size / 1000}k` : size}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="size-input"
              className="input"
              value={tradeSizeInput}
              onChange={(e) => setTradeSizeInput(e.target.value)}
              placeholder="5000"
              inputMode="decimal"
            />
          </div>

          <button type="submit" className="btn btn-gold" disabled={loading} style={{ height: "40px" }}>
            <RefreshCw size={14} className={loading ? "spin" : ""} />
            {loading ? "Auditing..." : "Run Guardrail"}
          </button>
        </form>

        {errorMsg && <div className="alert-banner error">{errorMsg}</div>}
      </section>

      {/* Verdict Hero Banner */}
      {report && snapshot && (
        <>
          <section className={`verdict-hero verdict-${report.verdict}`}>
            <div className="verdict-left">
              <div className="verdict-row">
                <span className={`verdict-pill ${report.verdict}`}>
                  {report.verdict === "ALLOW" && <ShieldCheck size={17} />}
                  {report.verdict === "WARN" && <ShieldAlert size={17} />}
                  {report.verdict === "DENY" && <ShieldX size={17} />}
                  {report.verdict}
                </span>

                <h2 className="token-heading">
                  {report.symbol}{" "}
                  <span className="token-sub">{report.name}</span>
                </h2>

                {originBadge && (
                  <span className={`origin-pill ${originBadge.isLive ? "live" : "fallback"}`}>
                    <Activity size={12} />
                    {originBadge.label}
                  </span>
                )}
              </div>

              <p className="verdict-summary">
                {report.verdict === "ALLOW" &&
                  `Proposed $${report.tradeSizeUsd?.toLocaleString("en-US")} swap at ${formatUsdPrice(
                    report.quotedPriceUsd,
                  )} clears all CoinGecko fair-price divergence and Solana pool liquidity guardrails.`}
                {report.verdict === "WARN" &&
                  `${report.triggers.length} guardrail warning(s) flagged. Verify execution venue or reduce clip size before signing.`}
                {report.verdict === "DENY" &&
                  `Execution blocked fail-closed by ${
                    report.triggers.filter((t) => t.severity === "BLOCK").length
                  } hard guardrail rule(s): ${report.triggers
                    .filter((t) => t.severity === "BLOCK")
                    .map((t) => t.code)
                    .join(", ")}.`}
              </p>

              <div className="digest-row">
                <span className="mono-chip">
                  MINT {shortenAddress(report.mint, 8, 6)}
                </span>
                <button
                  type="button"
                  className="mono-chip"
                  style={{ cursor: "pointer" }}
                  onClick={() => void handleCopy("hash", report.reportHashSha256)}
                  title="Copy full SHA-256 report digest"
                >
                  <Lock size={11} />
                  SHA-256 {report.reportHashSha256.slice(0, 16)}...
                  <Copy size={11} />
                  {copiedId === "hash" ? "Copied" : ""}
                </button>
                <span>Evaluated {new Date(report.evaluatedAtIso).toUTCString()}</span>
              </div>
            </div>

            <div className="gauge-panel">
              <RiskGauge score={report.riskScore} verdict={report.verdict} />
              <div className="gauge-meta">
                <span className="gauge-label">Composite Risk</span>
                <span
                  className={`gauge-band ${
                    report.verdict === "DENY"
                      ? "tone-crimson"
                      : report.verdict === "WARN"
                        ? "tone-amber"
                        : "tone-emerald"
                  }`}
                >
                  {report.riskBand}
                </span>
                <span className="gauge-sub">
                  {report.citations.length} cited endpoint{report.citations.length === 1 ? "" : "s"}
                </span>
              </div>
            </div>
          </section>

          {/* 4 Quantitative KPI Cards */}
          <section className="kpi-grid">
            <div className="kpi-card">
              <div className="kpi-label">
                <span>Fair Price vs Quote</span>
                <span className="tone-gold">{report.referenceFairPriceSource}</span>
              </div>
              <div className="kpi-value">{formatUsdPrice(report.referenceFairPriceUsd)}</div>
              <div className="kpi-sub">
                <span>Quoted: {formatUsdPrice(report.quotedPriceUsd)}</span>
                <span
                  className={
                    report.absDivergenceBps !== null && report.absDivergenceBps > report.policy.maxDivergenceBlockBps
                      ? "tone-crimson"
                      : report.absDivergenceBps !== null && report.absDivergenceBps > report.policy.maxDivergenceWarnBps
                        ? "tone-amber"
                        : "tone-emerald"
                  }
                >
                  {report.divergenceBps !== null
                    ? `${report.divergenceBps > 0 ? "+" : ""}${report.divergenceBps} bps`
                    : "No Ref"}
                </span>
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Top Pool Liquidity</span>
                <span>
                  {snapshot.topPools.length} {snapshot.topPools.length === 1 ? "Pool" : "Pools"}
                </span>
              </div>
              <div className="kpi-value">{formatCompactUsd(report.topPoolReserveUsd)}</div>
              <div className="kpi-sub">
                <span>Total: {formatCompactUsd(report.totalReserveUsd)}</span>
                <span
                  className={
                    (report.estimatedPriceImpactBps ?? 0) > report.policy.maxPriceImpactBlockBps
                      ? "tone-crimson"
                      : (report.estimatedPriceImpactBps ?? 0) > report.policy.maxPriceImpactWarnBps
                        ? "tone-amber"
                        : "tone-emerald"
                  }
                >
                  Impact: {report.estimatedPriceImpactBps !== null ? `${report.estimatedPriceImpactBps} bps` : "N/A"}
                </span>
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>24h Market Telemetry</span>
                <span>Turnover</span>
              </div>
              <div className="kpi-value">
                {snapshot.coingeckoPriceChange24hPct !== null
                  ? `${snapshot.coingeckoPriceChange24hPct > 0 ? "+" : ""}${snapshot.coingeckoPriceChange24hPct.toFixed(2)}%`
                  : snapshot.topPools[0]?.priceChange24hPct !== null &&
                      snapshot.topPools[0]?.priceChange24hPct !== undefined
                    ? `${snapshot.topPools[0].priceChange24hPct > 0 ? "+" : ""}${snapshot.topPools[0].priceChange24hPct.toFixed(2)}%`
                    : "N/A"}
              </div>
              <div className="kpi-sub">
                <span>24h Vol: {formatCompactUsd(snapshot.dexVolume24hUsd ?? snapshot.coingeckoVolume24hUsd)}</span>
                <span>
                  Vol/Liq: {report.volumeToLiquidityRatio !== null ? `${report.volumeToLiquidityRatio}x` : "N/A"}
                </span>
              </div>
            </div>

            <div className="kpi-card">
              <div className="kpi-label">
                <span>Onchain Trust &amp; Safe Clip</span>
                <span>Policy Max</span>
              </div>
              <div className="kpi-value">
                {depthReport ? formatCompactUsd(depthReport.recommendedMaxSingleClipUsd) : "N/A"}
              </div>
              <div className="kpi-sub">
                <span>GT Score: {snapshot.gtScore !== null ? `${snapshot.gtScore.toFixed(1)}/100` : "Public N/A"}</span>
                <span className={snapshot.coingeckoFairPriceUsd !== null ? "tone-emerald" : "tone-amber"}>
                  {snapshot.coingeckoFairPriceUsd !== null ? "CG Indexed" : "DEX Only"}
                </span>
              </div>
            </div>
          </section>

          {/* Main Tabbed Desk Workspace */}
          <section className="workspace-card">
            <div className="tab-bar">
              <div className="tab-list" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "rules"}
                  className={`tab-btn ${activeTab === "rules" ? "active" : ""}`}
                  onClick={() => setActiveTab("rules")}
                >
                  <ShieldAlert size={14} />
                  Guardrail Policy
                  <span className="tab-count">{report.triggers.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "pools"}
                  className={`tab-btn ${activeTab === "pools" ? "active" : ""}`}
                  onClick={() => setActiveTab("pools")}
                >
                  <Layers size={14} />
                  Pool Depth &amp; Venues
                  <span className="tab-count">{snapshot.topPools.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "citations"}
                  className={`tab-btn ${activeTab === "citations" ? "active" : ""}`}
                  onClick={() => setActiveTab("citations")}
                >
                  <FileCode2 size={14} />
                  Citations &amp; MCP JSON
                  <span className="tab-count">{report.citations.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "attestation"}
                  className={`tab-btn ${activeTab === "attestation" ? "active" : ""}`}
                  onClick={() => setActiveTab("attestation")}
                >
                  <Lock size={14} />
                  Solana Devnet Attestation
                </button>
              </div>

              {snapshot.warnings.length > 0 && (
                <span style={{ fontSize: "11px", color: "var(--gold-bright)", fontFamily: "var(--font-mono)" }}>
                  {snapshot.warnings[0]}
                </span>
              )}
            </div>

            <div className="tab-body">
              {/* Tab 1: Guardrail Policy Rules */}
              {activeTab === "rules" && (
                <div className="rules-layout">
                  <div>
                    <h3 className="section-title">
                      Active Guardrail Triggers ({report.triggers.length})
                    </h3>
                    {report.triggers.length === 0 ? (
                      <div className="trigger-card" style={{ borderColor: "rgba(52, 211, 153, 0.35)" }}>
                        <div className="trigger-head">
                          <span className="trigger-title tone-emerald">
                            <CheckCircle2 size={16} />
                            All Pre-Trade Guardrails Cleared
                          </span>
                          <span className="sev-badge PASS">ALLOW</span>
                        </div>
                        <p className="trigger-detail">
                          Quoted swap price, Solana DEX pool depth, constant-product price impact, and 24h orderflow
                          telemetry all sit safely inside configured policy limits.
                        </p>
                      </div>
                    ) : (
                      <div className="trigger-list">
                        {report.triggers.map((trigger) => (
                          <article key={trigger.code} className={`trigger-card ${trigger.severity}`}>
                            <div className="trigger-head">
                              <span className="trigger-title">
                                {trigger.severity === "BLOCK" ? (
                                  <ShieldX size={16} className="tone-crimson" />
                                ) : (
                                  <AlertTriangle size={16} className="tone-amber" />
                                )}
                                {trigger.title}
                              </span>
                              <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                                <span className="mono-chip">{trigger.code}</span>
                                <span className={`sev-badge ${trigger.severity}`}>
                                  {trigger.severity} (+{trigger.scoreImpact})
                                </span>
                              </div>
                            </div>
                            <p className="trigger-detail">{trigger.detail}</p>
                            <div className="trigger-metrics">
                              <span>
                                Observed: <strong>{trigger.observedValue}</strong>
                              </span>
                              <span>
                                Policy Threshold: <strong>{trigger.thresholdValue}</strong>
                              </span>
                              {trigger.citationIds.length > 0 && (
                                <button
                                  type="button"
                                  className="btn btn-xs btn-ghost"
                                  onClick={() => setActiveTab("citations")}
                                >
                                  Citations: {trigger.citationIds.join(", ")}
                                </button>
                              )}
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </div>

                  <div>
                    <h3 className="section-title">Verified Passed Checks ({report.passedChecks.length})</h3>
                    <div className="passed-box">
                      {report.passedChecks.length === 0 ? (
                        <p className="trigger-detail">No checks passed for this high-risk mint.</p>
                      ) : (
                        report.passedChecks.map((item) => (
                          <div key={item} className="passed-item">
                            <CheckCircle2 size={15} className="tone-emerald" style={{ flexShrink: 0, marginTop: "2px" }} />
                            <span>{item}</span>
                          </div>
                        ))
                      )}
                      <div style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: "10px", marginTop: "4px" }}>
                        <div className="kpi-label" style={{ marginBottom: "6px" }}>
                          <span>Active Thresholds</span>
                          <span>Fail-Closed: ON</span>
                        </div>
                        <div className="trigger-metrics">
                          <span>Divergence Block: &gt;{report.policy.maxDivergenceBlockBps} bps</span>
                          <span>Min Pool Liq: ${report.policy.minPoolLiquidityBlockUsd.toLocaleString("en-US")}</span>
                          <span>Max Clip/Reserve: {(report.policy.maxTradeToReserveBlockRatio * 100).toFixed(0)}%</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 2: Pool Depth & Venues */}
              {activeTab === "pools" && depthReport && fairReport && (
                <div>
                  <h3 className="section-title">
                    Solana DEX Pools vs CoinGecko Fair Price ({fairReport.overallStatus})
                  </h3>
                  <div className="data-table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Venue (DEX)</th>
                          <th>Pair</th>
                          <th>Pool Address</th>
                          <th>Pool Price</th>
                          <th>Spread vs CG</th>
                          <th>Reserve USD</th>
                          <th>24h Volume</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fairReport.venues.length === 0 ? (
                          <tr>
                            <td colSpan={8} style={{ color: "var(--text-muted)" }}>
                              No verified Solana liquidity pools found for this mint.
                            </td>
                          </tr>
                        ) : (
                          fairReport.venues.map((venue) => (
                            <tr key={venue.poolAddress}>
                              <td style={{ textTransform: "uppercase", color: "var(--gold-bright)" }}>
                                {venue.dexId}
                              </td>
                              <td>{venue.pairName}</td>
                              <td>{shortenAddress(venue.poolAddress, 6, 5)}</td>
                              <td>{formatUsdPrice(venue.dexPriceUsd)}</td>
                              <td
                                className={
                                  venue.status === "SEVERE_DISLOCATION"
                                    ? "tone-crimson"
                                    : venue.status === "DISLOCATED"
                                      ? "tone-amber"
                                      : "tone-emerald"
                                }
                              >
                                {venue.spreadVsFairBps !== null
                                  ? `${venue.spreadVsFairBps > 0 ? "+" : ""}${venue.spreadVsFairBps} bps`
                                  : "No CG Ref"}
                              </td>
                              <td>{formatCompactUsd(venue.reserveUsd)}</td>
                              <td>{formatCompactUsd(venue.volume24hUsd)}</td>
                              <td>
                                <span
                                  className={`sev-badge ${
                                    venue.status === "ALIGNED"
                                      ? "PASS"
                                      : venue.status === "SEVERE_DISLOCATION"
                                        ? "BLOCK"
                                        : "WARN"
                                  }`}
                                >
                                  {venue.status}
                                </span>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>

                  <h3 className="section-title" style={{ marginTop: "20px" }}>
                    Constant-Product Price Impact Curve (Recommended Max Clip:{" "}
                    {formatCompactUsd(depthReport.recommendedMaxSingleClipUsd)})
                  </h3>
                  <div className="depth-grid">
                    {depthReport.tiers.map((tier) => {
                      const pctWidth = Math.min(100, Math.max(4, (tier.estimatedPriceImpactBps / 1000) * 100));
                      return (
                        <div key={tier.tradeSizeUsd} className="depth-card">
                          <div className="trigger-head">
                            <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700 }}>
                              ${tier.tradeSizeUsd.toLocaleString("en-US")} Clip
                            </span>
                            <span
                              className={`sev-badge ${
                                tier.verdict === "ALLOW"
                                  ? "PASS"
                                  : tier.verdict === "DENY"
                                    ? "BLOCK"
                                    : "WARN"
                              }`}
                            >
                              {tier.verdict}
                            </span>
                          </div>
                          <div style={{ fontFamily: "var(--font-mono)", fontSize: "18px", fontWeight: 700 }}>
                            {tier.estimatedPriceImpactBps} bps
                          </div>
                          <div className="bar-track">
                            <div className={`bar-fill ${tier.verdict}`} style={{ width: `${pctWidth}%` }} />
                          </div>
                          <div style={{ fontSize: "11.5px", color: "var(--text-secondary)" }}>
                            {(tier.tradeToReserveRatio * 100).toFixed(2)}% of top pool &middot; {tier.note}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Tab 3: Citations & MCP JSON */}
              {activeTab === "citations" && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  <div>
                    <div className="trigger-head" style={{ marginBottom: "10px" }}>
                      <h3 className="section-title" style={{ margin: 0 }}>
                        Verifiable CoinGecko &amp; GeckoTerminal Citation Receipts ({report.citations.length})
                      </h3>
                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => {
                            const res = verifyReportIntegrity(report);
                            setIntegrityCheck({ mode: "clean", ...res });
                          }}
                        >
                          <ShieldCheck size={12} />
                          Verify SHA-256
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          style={{ color: "#fda4af", borderColor: "rgba(244,63,94,0.35)" }}
                          onClick={() => {
                            const tampered: RiskAuditReport = {
                              ...report,
                              quotedPriceUsd: (report.quotedPriceUsd ?? 0) + 0.01,
                            };
                            const res = verifyReportIntegrity(tampered);
                            setIntegrityCheck({ mode: "tampered", ...res });
                          }}
                        >
                          <AlertTriangle size={12} />
                          Simulate +$0.01 Tamper
                        </button>
                      </div>
                    </div>
                    {integrityCheck && (
                      <div
                        className={`alert-banner ${integrityCheck.valid ? "success" : "error"}`}
                        style={{ marginBottom: "12px" }}
                      >
                        <span>
                          {integrityCheck.valid ? (
                            <>
                              <strong>VERIFIED:</strong> Recomputed canonical SHA-256 (
                              <code>{integrityCheck.expectedHash.slice(0, 16)}...</code>) matches receipt bit-for-bit.
                            </>
                          ) : (
                            <>
                              <strong>TAMPER DETECTED (+$0.01 mutation):</strong> Expected{" "}
                              <code>{integrityCheck.actualHash.slice(0, 14)}...</code> vs recomputed{" "}
                              <code>{integrityCheck.expectedHash.slice(0, 14)}...</code>; cryptographic binding failed
                              deterministically.
                            </>
                          )}
                        </span>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => setIntegrityCheck(null)}
                        >
                          Dismiss
                        </button>
                      </div>
                    )}
                    <div className="data-table-wrap">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>ID</th>
                            <th>Provider</th>
                            <th>Status</th>
                            <th>Endpoint URL (Secret-Sanitized)</th>
                            <th>Payload SHA-256</th>
                            <th>Fields Cited</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.citations.map((cite) => (
                            <tr key={cite.id}>
                              <td className="tone-gold">{cite.id}</td>
                              <td>{cite.provider}</td>
                              <td className="tone-emerald">HTTP {cite.httpStatus}</td>
                              <td>
                                <a href={cite.endpointUrl} target="_blank" rel="noreferrer">
                                  {cite.endpointUrl.length > 56
                                    ? `${cite.endpointUrl.slice(0, 56)}...`
                                    : cite.endpointUrl}{" "}
                                  <ExternalLink size={11} style={{ verticalAlign: "middle" }} />
                                </a>
                              </td>
                              <td>{cite.payloadSha256.slice(0, 16)}...</td>
                              <td style={{ color: "var(--text-secondary)", whiteSpace: "normal", lineHeight: 1.4 }}>
                                {cite.fieldsUsed.join(", ")}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  <div className="code-panel">
                    <div className="code-head">
                      <span>MCP Tool Output: verify_solana_swap_quote</span>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => void handleCopy("mcp", mcpPreviewPayload)}
                      >
                        <Copy size={11} />
                        {copiedId === "mcp" ? "Copied JSON" : "Copy JSON"}
                      </button>
                    </div>
                    <pre className="code-pre">{mcpPreviewPayload}</pre>
                  </div>
                </div>
              )}

              {/* Tab 4: Solana Devnet Attestation */}
              {activeTab === "attestation" && attestationMemo && (
                <div className="attest-grid">
                  <div className="attest-card">
                    <div className="trigger-head">
                      <h3 className="section-title" style={{ margin: 0 }}>
                        Solana SPL Memo v2 Attestation Payload
                      </h3>
                      <span className="sev-badge PASS">
                        {attestationMemo.byteLength} / {attestationMemo.maxAllowedBytes} BYTES
                      </span>
                    </div>
                    <p className="trigger-detail">
                      Anchors the deterministic SHA-256 digest of this guardrail verdict and all CoinGecko citation
                      hashes directly onto Solana Devnet via the canonical SPL Memo v2 program (
                      <a
                        href={`https://explorer.solana.com/address/${attestationMemo.memoProgramId}?cluster=devnet`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        <code>{attestationMemo.memoProgramId}</code>{" "}
                        <ExternalLink size={11} style={{ verticalAlign: "middle" }} />
                      </a>
                      ).
                    </p>
                    <div className="code-panel">
                      <div className="code-head">
                        <span>UTF-8 Memo Instruction Data</span>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => void handleCopy("memo", attestationMemo.memoText)}
                        >
                          <Copy size={11} />
                          {copiedId === "memo" ? "Copied" : "Copy Memo"}
                        </button>
                      </div>
                      <pre className="code-pre">{attestationMemo.memoText}</pre>
                    </div>
                  </div>

                  <div className="attest-card">
                    <h3 className="section-title" style={{ margin: 0 }}>
                      Sign &amp; Broadcast on Solana Devnet
                    </h3>
                    <div className="trigger-metrics" style={{ flexDirection: "column", alignItems: "flex-start" }}>
                      <span>
                        Cluster: <strong>Solana Devnet (api.devnet.solana.com)</strong>
                      </span>
                      <span>
                        Signer:{" "}
                        <strong>
                          {walletPubkey
                            ? `${shortenAddress(walletPubkey, 8, 6)} (${walletBrand})`
                            : "No wallet connected"}
                        </strong>
                      </span>
                      <span>
                        Verdict Anchored: <strong>{attestationMemo.verdict} (Risk {attestationMemo.riskScore}/100)</strong>
                      </span>
                    </div>

                    {!walletPubkey ? (
                      <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", marginTop: "6px" }}>
                        <button
                          type="button"
                          className="btn btn-gold"
                          onClick={() => void handleWalletConnect("phantom")}
                        >
                          <Wallet size={14} />
                          Connect Phantom
                        </button>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleWalletConnect("solflare")}
                        >
                          Connect Solflare
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-gold"
                        disabled={txPending}
                        onClick={() => void handleAnchorOnDevnet()}
                      >
                        <Lock size={14} />
                        {txPending ? "Signing & Confirming on Devnet..." : "Anchor Verdict on Solana Devnet"}
                      </button>
                    )}

                    {txResult && (
                      <div className="alert-banner success">
                        <span>
                          Anchored! Tx <code>{shortenAddress(txResult.signature, 8, 8)}</code>
                        </span>
                        <a href={txResult.explorerUrl} target="_blank" rel="noreferrer">
                          Solana Explorer <ExternalLink size={12} style={{ verticalAlign: "middle" }} />
                        </a>
                      </div>
                    )}

                    <p className="trigger-detail" style={{ fontSize: "12px" }}>
                      Need Devnet SOL? Switch Phantom or Solflare to Devnet and request free test SOL from{" "}
                      <a href="https://faucet.solana.com/" target="_blank" rel="noreferrer">
                        faucet.solana.com
                      </a>
                      .
                    </p>
                  </div>
                </div>
              )}
            </div>
          </section>
        </>
      )}

      {/* Compliant Footer Attribution */}
      <footer className="footer">
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          <a
            className="cg-badge"
            href="https://www.coingecko.com/"
            target="_blank"
            rel="noreferrer"
          >
            Data provided by CoinGecko
            <ExternalLink size={13} />
          </a>
          <span>Solana onchain pool telemetry via CoinGecko / GeckoTerminal APIs</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap" }}>
          <a
            href="https://github.com/alphonshhhomenicmtu/geckoguard-solana-mcp"
            target="_blank"
            rel="noreferrer"
          >
            GitHub Repo &amp; MCP Server
          </a>
          <span>Fail-Closed Policy Engine &middot; Zero Stored Secrets</span>
        </div>
      </footer>
    </div>
  );
}
