import { Buffer } from "buffer";
import {
  Connection,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { SOLANA_MEMO_V2_PROGRAM_ID } from "@core/risk-engine.js";

export type WalletBrand = "phantom" | "solflare";

export interface SolanaBrowserProvider {
  isPhantom?: boolean;
  isSolflare?: boolean;
  publicKey?: { toBase58(): string; toString(): string } | null;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey?: { toBase58(): string } } | void>;
  disconnect: () => Promise<void>;
  signAndSendTransaction?: (
    transaction: Transaction,
    options?: { skipPreflight?: boolean; preflightCommitment?: string },
  ) => Promise<{ signature: string } | string>;
  signTransaction?: (transaction: Transaction) => Promise<Transaction>;
}

declare global {
  interface Window {
    phantom?: { solana?: SolanaBrowserProvider };
    solflare?: SolanaBrowserProvider;
    solana?: SolanaBrowserProvider;
  }
}

export const SOLANA_DEVNET_RPC = "https://api.devnet.solana.com";

export function detectAvailableWallets(): { phantom: boolean; solflare: boolean } {
  if (typeof window === "undefined") {
    return { phantom: false, solflare: false };
  }
  const phantom = Boolean(window.phantom?.solana?.isPhantom || window.solana?.isPhantom);
  const solflare = Boolean(window.solflare?.isSolflare);
  return { phantom, solflare };
}

export function getWalletProvider(brand: WalletBrand): SolanaBrowserProvider | null {
  if (typeof window === "undefined") return null;
  if (brand === "phantom") {
    return window.phantom?.solana ?? (window.solana?.isPhantom ? window.solana : null);
  }
  return window.solflare ?? null;
}

export async function connectSolanaWallet(brand: WalletBrand): Promise<{
  brand: WalletBrand;
  provider: SolanaBrowserProvider;
  publicKey: string;
}> {
  const provider = getWalletProvider(brand);
  if (!provider) {
    throw new Error(
      brand === "phantom"
        ? "Phantom browser extension not detected. Install Phantom or inspect the unsigned Devnet Memo payload below."
        : "Solflare browser extension not detected. Install Solflare or inspect the unsigned Devnet Memo payload below.",
    );
  }
  const res = await provider.connect();
  const pk =
    (res && "publicKey" in res && res.publicKey ? res.publicKey.toBase58() : null) ??
    provider.publicKey?.toBase58() ??
    provider.publicKey?.toString() ??
    null;
  if (!pk) {
    throw new Error("Wallet connected without returning a Solana public key.");
  }
  return { brand, provider, publicKey: pk };
}

export async function fetchDevnetBalanceSol(publicKeyBase58: string): Promise<number | null> {
  try {
    const connection = new Connection(SOLANA_DEVNET_RPC, "confirmed");
    const lamports = await connection.getBalance(new PublicKey(publicKeyBase58));
    return lamports / LAMPORTS_PER_SOL;
  } catch {
    return null;
  }
}

export async function submitDevnetMemoAttestation(
  provider: SolanaBrowserProvider,
  signerPubkeyBase58: string,
  memoText: string,
): Promise<{
  signature: string;
  explorerUrl: string;
  blockhash: string;
}> {
  const connection = new Connection(SOLANA_DEVNET_RPC, "confirmed");
  const feePayer = new PublicKey(signerPubkeyBase58);
  const memoProgramId = new PublicKey(SOLANA_MEMO_V2_PROGRAM_ID);

  const memoBytes = Buffer.from(memoText, "utf8");
  if (memoBytes.length > 566) {
    throw new Error(`Memo exceeds 566-byte SPL Memo v2 single-transaction limit (${memoBytes.length} bytes).`);
  }

  const instruction = new TransactionInstruction({
    keys: [{ pubkey: feePayer, isSigner: true, isWritable: false }],
    programId: memoProgramId,
    data: memoBytes,
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer,
    recentBlockhash: blockhash,
  }).add(instruction);

  let signature: string;
  if (typeof provider.signAndSendTransaction === "function") {
    const sent = await provider.signAndSendTransaction(tx, { preflightCommitment: "confirmed" });
    signature = typeof sent === "string" ? sent : sent.signature;
  } else if (typeof provider.signTransaction === "function") {
    const signed = await provider.signTransaction(tx);
    signature = await connection.sendRawTransaction(signed.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } else {
    throw new Error("Connected wallet does not support transaction signing.");
  }

  await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");

  return {
    signature,
    explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    blockhash,
  };
}
