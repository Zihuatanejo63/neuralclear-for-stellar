/**
 * Shared scenario plumbing for the three NeuralClear-for-Stellar demos
 * (happy path + two dispute paths). New work for Stellar Hacks: Full Orbit.
 *
 * Every scenario follows the same skeleton — fresh friendbot-funded
 * accounts, 2-of-3 multisig escrow, buyer locks the budget, metered
 * deliveries into the hash-chained audit log, netting, one x402-exact
 * settlement drawn on escrow, remainder refund, Ed25519-signed receipt,
 * Horizon verification. The scenarios differ only in WHO co-signs the
 * settlement and refund, and in which obligations the desk accepts as
 * verified. That is the whole point: the escrow's 2-of-3 threshold lets
 * the desk resolve either side's failure without ever being able to
 * move funds alone.
 */
import { writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { AuditChain } from "./audit-chain.js";
import { ReceiptSigner, receiptHash, verifyReceipt, type SignedReceipt } from "./receipt.js";
import {
  configureEscrow,
  escrowPayout,
  explorerTxUrl,
  friendbotFund,
  fundEscrow,
  verifyTxOnHorizon,
  xlmBalance,
} from "./stellar.js";
import { settleNetViaX402 } from "./x402-settle.js";
import { stroopsToXlm, type Obligation } from "./types.js";

export const BUDGET_XLM = "10.0000000";

// 9 buyer->seller services (7.10 XLM) + 3 seller->buyer credits (0.60 XLM)
// = 7.70 gross, netting to a single 6.50 XLM obligation.
export const SERVICES: { service: string; xlm: string }[] = [
  { service: "fetch-xlm-usd-price", xlm: "0.95" },
  { service: "summarize-market-note", xlm: "0.90" },
  { service: "translate-release-notes", xlm: "0.85" },
  { service: "classify-support-ticket", xlm: "0.80" },
  { service: "extract-invoice-fields", xlm: "0.75" },
  { service: "embed-document-chunk", xlm: "0.70" },
  { service: "moderate-comment", xlm: "0.65" },
  { service: "transcribe-audio-minute", xlm: "0.60" },
  { service: "generate-thumbnail", xlm: "0.90" },
];
export const CREDITS: { service: string; xlm: string }[] = [
  { service: "sla-credit-late-delivery", xlm: "0.25" },
  { service: "volume-rebate", xlm: "0.20" },
  { service: "cache-hit-refund", xlm: "0.15" },
];

export function xlmToStroops(xlm: string): bigint {
  const [whole, frac = ""] = xlm.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
}

export function log(step: string, msg: string): void {
  console.log(`[${step}] ${msg}`);
}

export interface OrderContext {
  buyer: Keypair;
  seller: Keypair;
  desk: Keypair;
  escrow: Keypair;
  audit: AuditChain;
  orderId: string;
  configTx: string;
  fundingTx: string;
  buyerBefore: string;
  sellerBefore: string;
}

/**
 * Fresh accounts -> friendbot -> 2-of-3 escrow configured -> buyer locks
 * the budget. Keys land in `.keys.<scenario>.json` (gitignored, mode
 * 600, never printed); the happy path keeps the original `.keys.json`.
 */
export async function setupOrder(scenario: string): Promise<OrderContext> {
  const buyer = Keypair.random();
  const seller = Keypair.random();
  const desk = Keypair.random();
  const escrow = Keypair.random();
  const keysFile = scenario === "happy-path" ? ".keys.json" : `.keys.${scenario}.json`;
  writeFileSync(
    keysFile,
    JSON.stringify(
      {
        note: "Stellar TESTNET demo keys only. Gitignored. Never reuse on mainnet.",
        scenario,
        buyer: buyer.secret(),
        seller: seller.secret(),
        desk: desk.secret(),
        escrow: escrow.secret(),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  log("accounts", `buyer  ${buyer.publicKey()}`);
  log("accounts", `seller ${seller.publicKey()}`);
  log("accounts", `desk   ${desk.publicKey()}`);
  log("accounts", `escrow ${escrow.publicKey()}`);

  await Promise.all([
    friendbotFund(buyer.publicKey()),
    friendbotFund(seller.publicKey()),
    friendbotFund(desk.publicKey()),
    friendbotFund(escrow.publicKey()),
  ]);
  log("accounts", "all four accounts friendbot-funded on testnet");

  const audit = new AuditChain();
  const orderId = `order-${scenario}-${Date.now()}`;

  const configTx = await configureEscrow(escrow, {
    buyer: buyer.publicKey(),
    seller: seller.publicKey(),
    desk: desk.publicKey(),
  });
  audit.append("escrow.configured", {
    escrow: escrow.publicKey(),
    signers: [buyer.publicKey(), seller.publicKey(), desk.publicKey()],
    threshold: 2,
    txHash: configTx,
  });
  log("escrow", `2-of-3 multisig configured: ${explorerTxUrl(configTx)}`);

  const sellerBefore = await xlmBalance(seller.publicKey());
  const buyerBefore = await xlmBalance(buyer.publicKey());

  const fundingTx = await fundEscrow(buyer, escrow.publicKey(), BUDGET_XLM);
  audit.append("escrow.deposit", {
    orderId,
    from: buyer.publicKey(),
    escrow: escrow.publicKey(),
    budgetStroops: xlmToStroops(BUDGET_XLM).toString(),
    txHash: fundingTx,
  });
  log("escrow", `buyer locked ${BUDGET_XLM} XLM budget: ${explorerTxUrl(fundingTx)}`);

  return { buyer, seller, desk, escrow, audit, orderId, configTx, fundingTx, buyerBefore, sellerBefore };
}

/** Meter the given deliveries into obligations + audit-chain entries. */
export function meterDeliveries(
  ctx: OrderContext,
  services: { service: string; xlm: string }[],
  credits: { service: string; xlm: string }[],
): Obligation[] {
  const obligations: Obligation[] = [];
  let seq = 0;
  const add = (item: { service: string; xlm: string }, payer: string, payee: string, kind: string) => {
    const obligation: Obligation = {
      id: `${ctx.orderId}-${kind}-${++seq}`,
      orderId: ctx.orderId,
      payer,
      payee,
      amountStroops: xlmToStroops(item.xlm),
      service: item.service,
      deliveredAt: new Date().toISOString(),
    };
    obligations.push(obligation);
    ctx.audit.append("delivery", {
      ...obligation,
      amountStroops: obligation.amountStroops.toString(),
    });
  };
  for (const s of services) add(s, ctx.buyer.publicKey(), ctx.seller.publicKey(), "svc");
  for (const c of credits) add(c, ctx.seller.publicKey(), ctx.buyer.publicKey(), "credit");
  log(
    "metering",
    `${obligations.length} deliveries metered into hash-chained audit log (head ${ctx.audit.headHash().slice(0, 16)}…)`,
  );
  return obligations;
}

export type SettlementMode = "x402-exact" | "direct-payment-fallback";

/**
 * Settle the net amount from escrow to the seller via real x402 exact,
 * co-signed by the given two escrow signers. On facilitator failure,
 * fall back to a multisig escrow payout with the same signers and say
 * so loudly — never fake an x402 settlement.
 */
export async function settleNet(
  ctx: OrderContext,
  netStroops: bigint,
  coSigners: [Keypair, Keypair],
  coSignerNames: string,
): Promise<{ txHash: string; mode: SettlementMode }> {
  try {
    const result = await settleNetViaX402({
      escrowPublicKey: ctx.escrow.publicKey(),
      sellerPublicKey: ctx.seller.publicKey(),
      amountStroops: netStroops,
      coSigners,
    });
    log(
      "x402",
      `net ${stroopsToXlm(netStroops)} XLM settled via x402 exact (co-signed ${coSignerNames}, facilitator-sponsored fee): ${explorerTxUrl(result.txHash)}`,
    );
    return { txHash: result.txHash, mode: "x402-exact" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log("x402", `x402 leg failed, falling back to multisig escrow payout. Exact error: ${message}`);
    const txHash = await escrowPayout(
      ctx.escrow.publicKey(),
      [{ destination: ctx.seller.publicKey(), amountXlm: stroopsToXlm(netStroops) }],
      coSigners,
    );
    log("fallback", `net paid by multisig escrow payout (co-signed ${coSignerNames}): ${explorerTxUrl(txHash)}`);
    return { txHash, mode: "direct-payment-fallback" };
  }
}

/** Refund budget-minus-net to the buyer's address, co-signed as given.
 *  A payment TO the buyer needs no buyer signature — which is exactly
 *  why the buyer-gone dispute can still return the remainder. */
export async function refundRemainder(
  ctx: OrderContext,
  netStroops: bigint,
  coSigners: [Keypair, Keypair],
  coSignerNames: string,
): Promise<{ txHash: string; refundStroops: bigint }> {
  const refundStroops = xlmToStroops(BUDGET_XLM) - netStroops;
  const txHash = await escrowPayout(
    ctx.escrow.publicKey(),
    [{ destination: ctx.buyer.publicKey(), amountXlm: stroopsToXlm(refundStroops) }],
    coSigners,
  );
  ctx.audit.append("escrow.refund", {
    orderId: ctx.orderId,
    to: ctx.buyer.publicKey(),
    amountStroops: refundStroops.toString(),
    coSigners: coSignerNames,
    txHash,
  });
  log(
    "escrow",
    `refunded ${stroopsToXlm(refundStroops)} XLM remainder to buyer (co-signed ${coSignerNames}): ${explorerTxUrl(txHash)}`,
  );
  return { txHash, refundStroops };
}

/** Issue the signed receipt, then prove: verifies, tamper rejected, chain intact. */
export function issueReceipt(
  ctx: OrderContext,
  params: {
    scenario: string;
    outcome: string;
    grossStroops: bigint;
    netStroops: bigint;
    obligationsCount: number;
    settlementTx: string;
    settlementMode: SettlementMode;
    refundTx: string;
  },
): SignedReceipt {
  const signer = ReceiptSigner.generate();
  const receipt = signer.sign({
    receiptId: `receipt-${ctx.orderId}`,
    scenario: params.scenario,
    outcome: params.outcome,
    batchId: ctx.orderId,
    payer: ctx.buyer.publicKey(),
    payee: ctx.seller.publicKey(),
    grossStroops: params.grossStroops,
    netStroops: params.netStroops,
    obligationsCount: params.obligationsCount,
    auditHeadHash: ctx.audit.headHash(),
    txHash: params.settlementTx,
    explorerUrl: explorerTxUrl(params.settlementTx),
    settlementMode: params.settlementMode,
    escrowAccount: ctx.escrow.publicKey(),
    escrowFundingTxHash: ctx.fundingTx,
    escrowRefundTxHash: params.refundTx,
    issuedAt: new Date().toISOString(),
  });
  ctx.audit.append("receipt.issued", { receiptHash: receiptHash(receipt) });

  const receiptOk = verifyReceipt(receipt);
  const tampered = {
    ...receipt,
    payload: { ...receipt.payload, netStroops: receipt.payload.netStroops + 1n },
  };
  const tamperDetected = !verifyReceipt(tampered);
  const chainOk = ctx.audit.verify();
  log(
    "receipt",
    `signed receipt verifies: ${receiptOk}; tampered receipt rejected: ${tamperDetected}; audit chain intact: ${chainOk}`,
  );
  if (!receiptOk || !tamperDetected || !chainOk) {
    throw new Error("receipt/audit verification failed");
  }
  return receipt;
}

/** Independently verify each tx on Horizon: successful === true. */
export async function verifyTxs(txs: [string, string][]): Promise<void> {
  for (const [label, hash] of txs) {
    const v = await verifyTxOnHorizon(hash);
    log("verify", `${label} tx ${hash.slice(0, 16)}… successful=${v.successful} ledger=${v.ledger}`);
    if (!v.successful) throw new Error(`${label} tx not successful on Horizon`);
  }
}

/** Print before/after balances for buyer and seller. */
export async function reportBalances(
  ctx: OrderContext,
  netStroops: bigint,
  refundStroops: bigint,
): Promise<{ buyerAfter: string; sellerAfter: string }> {
  const sellerAfter = await xlmBalance(ctx.seller.publicKey());
  const buyerAfter = await xlmBalance(ctx.buyer.publicKey());
  log("balances", `seller ${ctx.sellerBefore} -> ${sellerAfter} XLM (net +${stroopsToXlm(netStroops)})`);
  log(
    "balances",
    `buyer  ${ctx.buyerBefore} -> ${buyerAfter} XLM (budget -${BUDGET_XLM}, refund +${stroopsToXlm(refundStroops)}, minus funding tx fee)`,
  );
  return { buyerAfter, sellerAfter };
}

/** Assemble + write the evidence JSON for a scenario run. */
export function writeEvidence(
  file: string,
  ctx: OrderContext,
  params: {
    scenario: string;
    outcome: string;
    grossStroops: bigint;
    netStroops: bigint;
    refundStroops: bigint;
    obligationsCount: number;
    settlementMode: SettlementMode;
    settlementTx: string;
    refundTx: string;
    receipt: SignedReceipt;
    extra?: Record<string, unknown>;
  },
): void {
  const evidence = {
    network: "stellar:testnet",
    scenario: params.scenario,
    outcome: params.outcome,
    orderId: ctx.orderId,
    accounts: {
      buyer: ctx.buyer.publicKey(),
      seller: ctx.seller.publicKey(),
      desk: ctx.desk.publicKey(),
      escrow: ctx.escrow.publicKey(),
    },
    budgetXlm: BUDGET_XLM,
    grossXlm: stroopsToXlm(params.grossStroops),
    netXlm: stroopsToXlm(params.netStroops),
    refundXlm: stroopsToXlm(params.refundStroops),
    obligationsCount: params.obligationsCount,
    settlementMode: params.settlementMode,
    txHashes: {
      escrowConfig: ctx.configTx,
      escrowFunding: ctx.fundingTx,
      settlement: params.settlementTx,
      escrowRefund: params.refundTx,
    },
    explorerUrls: {
      escrowConfig: explorerTxUrl(ctx.configTx),
      escrowFunding: explorerTxUrl(ctx.fundingTx),
      settlement: explorerTxUrl(params.settlementTx),
      escrowRefund: explorerTxUrl(params.refundTx),
    },
    auditHeadHash: params.receipt.payload.auditHeadHash,
    auditEntries: ctx.audit.entries().length,
    ...(params.extra ?? {}),
    receipt: {
      ...params.receipt,
      payload: {
        ...params.receipt.payload,
        grossStroops: params.receipt.payload.grossStroops.toString(),
        netStroops: params.receipt.payload.netStroops.toString(),
      },
    },
  };
  writeFileSync(file, JSON.stringify(evidence, null, 2));
  log("done", `evidence written to ${file}`);
}
