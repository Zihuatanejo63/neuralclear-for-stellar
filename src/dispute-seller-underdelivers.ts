/**
 * Dispute path B — the seller under-delivers.
 *
 *   npm run demo:dispute-seller-underdelivers
 *
 * The order promised 9 services + 3 credits (7.70 XLM gross, 6.50 net,
 * same as the happy path). The seller actually delivers only the first
 * 5 services and honours 1 credit; the other 7 promised items never
 * happen and therefore never enter the hash-chained audit log. There
 * is no delivery evidence for them, so they are not payable — the desk
 * pays only for verified deliveries:
 *
 *   verified services  0.95+0.90+0.85+0.80+0.75 = 4.25 XLM (buyer->seller)
 *   verified credit    0.25                     = 0.25 XLM (seller->buyer)
 *   verified gross                              = 4.50 XLM
 *   verified net (one x402 payment)             = 4.00 XLM to seller
 *   refunded to buyer (10.00 budget - 4.00)     = 6.00 XLM
 *   unverified/excluded: 4 services (2.85) + 2 credits (0.35) = 3.20 gross
 *
 * Also proven on the way: the clearing desk ALONE cannot move escrow
 * funds either (single-signed payout rejected tx_bad_auth). The desk
 * is an adjudicator with a co-signature, not a custodian.
 *
 * Fresh testnet accounts every run; evidence lands in
 * evidence.dispute-seller-underdelivers.local.json.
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
  xlmToStroops,
} from "./common.js";
import { netObligations } from "./netting.js";
import { attemptSingleSignerPayout } from "./stellar.js";
import { stroopsToXlm } from "./types.js";

const SCENARIO = "dispute-seller-underdelivers";
const OUTCOME =
  "seller delivered 5 of 9 services and 1 of 3 credits; desk paid only verified deliveries (net 4.00 XLM via x402 co-signed desk+buyer) and refunded the rest (6.00 XLM) to buyer";

const DELIVERED_SERVICES = SERVICES.slice(0, 5);
const DELIVERED_CREDITS = CREDITS.slice(0, 1);
const MISSING_SERVICES = SERVICES.slice(5);
const MISSING_CREDITS = CREDITS.slice(1);

function sumStroops(items: { xlm: string }[]): bigint {
  return items.reduce((acc, i) => acc + xlmToStroops(i.xlm), 0n);
}

async function main(): Promise<void> {
  const ctx = await setupOrder(SCENARIO);

  // Only verified deliveries enter the audit log / obligation set.
  const obligations = meterDeliveries(ctx, DELIVERED_SERVICES, DELIVERED_CREDITS);
  const missingGross = sumStroops(MISSING_SERVICES) + sumStroops(MISSING_CREDITS);
  log(
    "dispute",
    `seller under-delivered: ${DELIVERED_SERVICES.length}/${SERVICES.length} services, ` +
      `${DELIVERED_CREDITS.length}/${CREDITS.length} credits verified; ` +
      `${MISSING_SERVICES.length + MISSING_CREDITS.length} promised items have no delivery evidence ` +
      `(${stroopsToXlm(missingGross)} XLM gross excluded as unverified)`,
  );
  ctx.audit.append("dispute.opened", {
    orderId: ctx.orderId,
    reason: "seller-underdelivery",
    promisedServices: SERVICES.length,
    deliveredServices: DELIVERED_SERVICES.length,
    promisedCredits: CREDITS.length,
    deliveredCredits: DELIVERED_CREDITS.length,
    excludedGrossStroops: missingGross.toString(),
  });

  const netting = netObligations(obligations);
  if (netting.transfers.length !== 1) {
    throw new Error(`expected exactly 1 net transfer, got ${netting.transfers.length}`);
  }
  const net = netting.transfers[0];
  // The partial-payment math, stated explicitly and asserted:
  // verified gross 4.50 (4.25 services + 0.25 credit) -> net 4.00.
  const expectedGross = xlmToStroops("4.50");
  const expectedNet = xlmToStroops("4.00");
  if (netting.grossStroops !== expectedGross || net.amountStroops !== expectedNet) {
    throw new Error(
      `partial math mismatch: gross ${stroopsToXlm(netting.grossStroops)} (want 4.50), net ${stroopsToXlm(net.amountStroops)} (want 4.00)`,
    );
  }
  ctx.audit.append("settlement.net", {
    orderId: ctx.orderId,
    grossStroops: netting.grossStroops.toString(),
    netStroops: netting.netStroops.toString(),
    obligationsCount: obligations.length,
    from: net.from,
    to: net.to,
    note: "verified deliveries only; unverified items excluded",
  });
  log(
    "netting",
    `verified ${obligations.length} obligations: gross ${stroopsToXlm(netting.grossStroops)} XLM ` +
      `(services ${stroopsToXlm(sumStroops(DELIVERED_SERVICES))} - credit ${stroopsToXlm(sumStroops(DELIVERED_CREDITS))}) ` +
      `-> net ${stroopsToXlm(netting.netStroops)} XLM to seller; refund will be budget 10.00 - net 4.00 = 6.00 XLM`,
  );

  // Negative proof: even the desk alone cannot move escrow funds.
  const attempt = await attemptSingleSignerPayout(
    ctx.escrow.publicKey(),
    ctx.desk.publicKey(),
    stroopsToXlm(net.amountStroops),
    ctx.desk,
  );
  ctx.audit.append("escrow.unauthorized-attempt", {
    orderId: ctx.orderId,
    loneSigner: "desk",
    amountStroops: net.amountStroops.toString(),
    rejected: attempt.rejected,
    resultCode: attempt.resultCode,
  });
  log(
    "negative-proof",
    `desk alone tried to withdraw ${stroopsToXlm(net.amountStroops)} XLM from escrow -> rejected=${attempt.rejected}, Horizon result code: ${attempt.resultCode}`,
  );
  if (!attempt.rejected) {
    throw new Error(`single-signer payout was not rejected as tx_bad_auth: ${attempt.detail}`);
  }

  const chainOk = ctx.audit.verify();
  log("dispute", `desk verified audit chain intact: ${chainOk} (${ctx.audit.entries().length} entries)`);
  if (!chainOk) throw new Error("audit chain failed verification");
  ctx.audit.append("dispute.resolved", {
    orderId: ctx.orderId,
    resolution: "pay verified deliveries only; refund remainder to buyer",
    coSigners: "desk+buyer",
  });

  // Desk + buyer settle the verified partial net via x402...
  const settlement = await settleNet(ctx, net.amountStroops, [ctx.desk, ctx.buyer], "desk+buyer");
  // ...and refund everything else to the buyer.
  const refund = await refundRemainder(ctx, net.amountStroops, [ctx.desk, ctx.buyer], "desk+buyer");
  if (refund.refundStroops !== xlmToStroops("6.00")) {
    throw new Error(`refund mismatch: ${stroopsToXlm(refund.refundStroops)} (want 6.00)`);
  }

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

  writeEvidence("evidence.dispute-seller-underdelivers.local.json", ctx, {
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
      partialMath: {
        promisedServices: SERVICES.length,
        deliveredServices: DELIVERED_SERVICES.length,
        promisedCredits: CREDITS.length,
        deliveredCredits: DELIVERED_CREDITS.length,
        verifiedServicesXlm: stroopsToXlm(sumStroops(DELIVERED_SERVICES)),
        verifiedCreditsXlm: stroopsToXlm(sumStroops(DELIVERED_CREDITS)),
        verifiedGrossXlm: stroopsToXlm(netting.grossStroops),
        netToSellerXlm: stroopsToXlm(net.amountStroops),
        refundToBuyerXlm: stroopsToXlm(refund.refundStroops),
        excludedUnverifiedGrossXlm: stroopsToXlm(missingGross),
      },
      negativeProof: {
        loneSigner: "desk",
        attemptedAmountXlm: stroopsToXlm(net.amountStroops),
        rejected: attempt.rejected,
        horizonResultCode: attempt.resultCode,
        detail: attempt.detail,
      },
    },
  });
  console.log("\nDispute resolved on Stellar testnet: seller paid for verified work only, buyer refunded the rest ✔");
}

main().catch((err) => {
  console.error("dispute-seller-underdelivers failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
