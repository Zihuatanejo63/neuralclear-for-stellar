import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { canonicalStringify } from "./canonical.js";

/**
 * Ed25519-signed settlement receipts.
 *
 * Adapted during Stellar Hacks: Full Orbit from the author's earlier
 * Concordium hackathon entry; payload fields re-pointed at Stellar
 * (stroops, escrow account, settlement mode).
 *
 * A receipt closes one netting batch: it binds the parties, the gross and
 * net amounts, the number of obligations collapsed, the audit chain's head
 * hash, and — once the x402 leg has run — the on-chain transaction hash
 * and its stellar.expert URL. The settlement engine signs the canonical form
 * of the payload; anyone with the public key can verify.
 */

export interface ReceiptPayload {
  receiptId: string;
  /** Which scenario closed this batch, e.g. "happy-path",
   *  "dispute-buyer-gone", "dispute-seller-underdelivers". */
  scenario: string;
  /** Human-readable outcome, e.g. who co-signed and why. */
  outcome: string;
  /** Id of the netting batch this receipt closes. */
  batchId: string;
  /** Net payer (usually the buyer). */
  payer: string;
  /** Net payee (usually the seller). */
  payee: string;
  /** Gross volume of the batch before netting, stroops. */
  grossStroops: bigint;
  /** Amount actually settled on-chain, stroops. */
  netStroops: bigint;
  /** How many micro-obligations were collapsed into this settlement. */
  obligationsCount: number;
  /** Head hash of the audit chain at settlement time. */
  auditHeadHash: string;
  /** On-chain transaction hash of the net settlement; null if not settled. */
  txHash: string | null;
  /** How the net amount settled: real x402 exact scheme, or fallback. */
  settlementMode: "x402-exact" | "direct-payment-fallback";
  /** Escrow account that held the budget (G... address). */
  escrowAccount: string;
  /** Tx hash that locked the budget into escrow. */
  escrowFundingTxHash: string;
  /** Tx hash that refunded the unspent remainder to the buyer. */
  escrowRefundTxHash: string | null;
  /** stellar.expert transaction URL; null if not settled on-chain. */
  explorerUrl: string | null;
  /** ISO-8601 issue time. */
  issuedAt: string;
}

export interface SignedReceipt {
  payload: ReceiptPayload;
  /** Signer's Ed25519 public key, raw 32 bytes, hex. */
  signerPublicKeyHex: string;
  /** Ed25519 signature over canonicalStringify(payload), base64. */
  signatureBase64: string;
}

function publicKeyHex(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return Buffer.from(jwk.x, "base64url").toString("hex");
}

export class ReceiptSigner {
  private constructor(
    private readonly privateKey: KeyObject,
    readonly publicKey: KeyObject,
  ) {}

  /** Generates a fresh Ed25519 key pair (demo engine identity). */
  static generate(): ReceiptSigner {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    return new ReceiptSigner(privateKey, publicKey);
  }

  /** This signer's public key, raw hex — publish it next to the receipts. */
  get publicKeyHex(): string {
    return publicKeyHex(this.publicKey);
  }

  /** Signs a receipt payload and returns the signed receipt. */
  sign(payload: ReceiptPayload): SignedReceipt {
    const data = Buffer.from(canonicalStringify(payload), "utf8");
    const signature = cryptoSign(null, data, this.privateKey);
    return {
      payload,
      signerPublicKeyHex: this.publicKeyHex,
      signatureBase64: signature.toString("base64"),
    };
  }
}

/** Verifies a signed receipt against the public key embedded in it. */
export function verifyReceipt(receipt: SignedReceipt): boolean {
  try {
    const raw = Buffer.from(receipt.signerPublicKeyHex, "hex");
    if (raw.length !== 32) return false;
    // Rebuild a KeyObject from the raw Ed25519 public key via JWK.
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
      format: "jwk",
    });
    const data = Buffer.from(canonicalStringify(receipt.payload), "utf8");
    return cryptoVerify(
      null,
      data,
      publicKey,
      Buffer.from(receipt.signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

/** SHA-256 over the canonical signed receipt — the receipt's own id-hash. */
export function receiptHash(receipt: SignedReceipt): string {
  return createHash("sha256").update(canonicalStringify(receipt)).digest("hex");
}
