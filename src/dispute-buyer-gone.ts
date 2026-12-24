/**
 * Dispute path A — the buyer disappears after delivery.
 *
 *   npm run demo:dispute-buyer-gone
 *
 * The seller delivers all 12 metered services (hash-chained evidence
 * exists), then the buyer never confirms and never co-signs. In a plain
 * x402 world the seller simply does not get paid. Here the budget is
 * already locked in the 2-of-3 escrow, so:
 *
 *   1. seller alone tries to pull the net out of escrow
 *      -> Horizon rejects it: tx_bad_auth (weight 1 < threshold 2).
 *      This negative proof is the trust-minimization guarantee.
 *   2. the desk verifies the audit chain (delivery evidence intact)
 *      and opens/resolves the dispute on the record.
 *   3. desk + seller co-sign the x402 auth entry: net 6.50 XLM
 *      settles from escrow to seller, no buyer signature involved.
 *   4. desk + seller refund the 3.50 XLM remainder TO the buyer's
 *      address — a payment to the buyer needs no buyer signature,
 *      so even a vanished buyer gets their unspent budget back.
 *   5. signed receipt states the scenario and outcome.
 *
 * Fresh testnet accounts every run; evidence (including the rejected
 * single-signer attempt) lands in evidence.dispute-buyer-gone.local.json.
 */
import {
  CREDITS,
  SERVICES,
  issueReceipt,
  log,
  meterDeliveries,
  refundRemainder,
  reportBalances,
  setupOrder,
  settleNet,
  verifyTxs,
  writeEvidence,
} from "./common.js";
import { netObligations } from "./netting.js";
import { attemptSingleSignerPayout } from "./stellar.js";
import { stroopsToXlm } from "./types.js";

const SCENARIO = "dispute-buyer-gone";
const OUTCOME =
  "buyer vanished after full delivery; desk verified audit chain; net settled via x402 co-signed desk+seller (no buyer signature); remainder refunded to buyer address co-signed desk+seller";

async function main(): Promise<void> {
  const ctx = await setupOrder(SCENARIO);

  // Seller delivers everything; evidence is hash-chained.
  const obligations = meterDeliveries(ctx, SERVICES, CREDITS);
  const netting = netObligations(obligations);
  if (netting.transfers.length !== 1) {
    throw new Error(`expected exactly 1 net transfer, got ${netting.transfers.length}`);
  }
  const net = netting.transfers[0];
  ctx.audit.append("settlement.net", {
    orderId: ctx.orderId,
    grossStroops: netting.grossStroops.toString(),
    netStroops: netting.netStroops.toString(),
    obligationsCount: obligations.length,
    from: net.from,
    to: net.to,
  });
  log(
    "netting",
    `${obligations.length} obligations: gross ${stroopsToXlm(netting.grossStroops)} XLM -> net ${stroopsToXlm(netting.netStroops)} XLM owed to seller`,
  );

  // The buyer never confirms. Dispute opens on the record.
  log("dispute", "buyer did not confirm delivery and is unreachable — opening dispute");
  ctx.audit.append("dispute.opened", {
    orderId: ctx.orderId,
    reason: "buyer-unresponsive-after-delivery",
    obligationsCount: obligations.length,
  });

  // Negative proof: the seller alone cannot pull funds from escrow.
  const attempt = await attemptSingleSignerPayout(
    ctx.escrow.publicKey(),
    ctx.seller.publicKey(),
    stroopsToXlm(net.amountStroops),
    ctx.seller,
  );
  ctx.audit.append("escrow.unauthorized-attempt", {
    orderId: ctx.orderId,
    loneSigner: "seller",
    amountStroops: net.amountStroops.toString(),
    rejected: attempt.rejected,
    resultCode: attempt.resultCode,
  });
  log(
    "negative-proof",
    `seller alone tried to withdraw ${stroopsToXlm(net.amountStroops)} XLM from escrow -> rejected=${attempt.rejected}, Horizon result code: ${attempt.resultCode}`,
  );
  if (!attempt.rejected) {
    throw new Error(`single-signer payout was not rejected as tx_bad_auth: ${attempt.detail}`);
  }

  // Desk adjudicates from the evidence: chain intact => delivery stands.
  const chainOk = ctx.audit.verify();
  log("dispute", `desk verified audit chain intact: ${chainOk} (${ctx.audit.entries().length} entries)`);
  if (!chainOk) throw new Error("audit chain failed verification; desk cannot resolve for seller");
  ctx.audit.append("dispute.resolved", {
    orderId: ctx.orderId,
    resolution: "delivery-evidence-verified; pay seller net, refund buyer remainder",
    coSigners: "desk+seller",
  });

  // Desk + seller settle the net via x402 — buyer signature not needed.
  const settlement = await settleNet(ctx, net.amountStroops, [ctx.desk, ctx.seller], "desk+seller");
  // Remainder goes back TO the buyer's address, also desk + seller.
  const refund = await refundRemainder(ctx, net.amountStroops, [ctx.desk, ctx.seller], "desk+seller");

  const receipt = issueReceipt(ctx, {
    scenario: SCENARIO,
    outcome: OUTCOME,
    grossStroops: netting.grossStroops,
    netStroops: netting.netStroops,
    obligationsCount: obligations.length,
    settlementTx: settlement.txHash,
    settlementMode: settlement.mode,
    refundTx: refund.txHash,
  });

  await verifyTxs([
    ["escrow config", ctx.configTx],
    ["escrow funding", ctx.fundingTx],
    ["settlement", settlement.txHash],
    ["refund", refund.txHash],
  ]);
  await reportBalances(ctx, net.amountStroops, refund.refundStroops);

  writeEvidence("evidence.dispute-buyer-gone.local.json", ctx, {
    scenario: SCENARIO,
    outcome: OUTCOME,
    grossStroops: netting.grossStroops,
    netStroops: netting.netStroops,
    refundStroops: refund.refundStroops,
    obligationsCount: obligations.length,
    settlementMode: settlement.mode,
    settlementTx: settlement.txHash,
    refundTx: refund.txHash,
    receipt,
    extra: {
      negativeProof: {
        loneSigner: "seller",
        attemptedAmountXlm: stroopsToXlm(net.amountStroops),
        rejected: attempt.rejected,
        horizonResultCode: attempt.resultCode,
        detail: attempt.detail,
      },
    },
  });
  console.log("\nDispute resolved on Stellar testnet: seller paid, buyer remainder returned, nobody acted alone ✔");
}

main().catch((err) => {
  console.error("dispute-buyer-gone failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
