/**
 * Shared domain types for the NeuralClear-for-Stellar settlement loop.
 *
 * Adapted during Stellar Hacks: Full Orbit from the author's earlier
 * Concordium hackathon entry (neuralclear-for-trusted-agents): same
 * obligation/netting model, amounts now in stroops
 * (1 XLM = 10_000_000 stroops, 7 decimals), carried as bigint end-to-end
 * so netting never loses precision. Account identifiers are Stellar
 * ed25519 public keys (G... addresses) as plain strings.
 */

/** A single metered micro-obligation created by one service delivery. */
export interface Obligation {
  /** Unique obligation id (also the audit-chain entry key). */
  id: string;
  /** Order this delivery belongs to. */
  orderId: string;
  /** Account that owes the money (the buyer of the service). */
  payer: string;
  /** Account that earned the money (the seller of the service). */
  payee: string;
  /** Amount owed, in stroops. Must be > 0. */
  amountStroops: bigint;
  /** Skill / service that was delivered, e.g. "fetch-xlm-usd-price". */
  service: string;
  /** ISO-8601 timestamp of the delivery. */
  deliveredAt: string;
}

/** One net settlement transfer produced by the netting engine. */
export interface NetTransfer {
  from: string;
  to: string;
  amountStroops: bigint;
}

/** Result of netting a batch of obligations. */
export interface NettingResult {
  /** Net position per account: positive = should receive, negative = should pay. */
  positions: Map<string, bigint>;
  /** Minimal set of transfers that settles every position. */
  transfers: NetTransfer[];
  /** Sum of all obligation amounts (gross volume before netting). */
  grossStroops: bigint;
  /** Sum of the net transfers (what actually moves on-chain). */
  netStroops: bigint;
}

/** Format stroops as a decimal XLM string with 7 fractional digits. */
export function stroopsToXlm(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0");
  return `${sign}${whole}.${frac}`;
}
