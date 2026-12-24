/**
 * NeuralClear for Stellar — happy-path testnet demo.
 *
 *   npm run demo
 *
 * Fresh buyer / seller / clearing-desk / escrow accounts are created and
 * friendbot-funded on every run (keys land in .keys.json, gitignored,
 * never printed), then the full loop runs against Stellar testnet:
 *
 *   1. escrow configured as 2-of-3 multisig (buyer, seller, desk)
 *   2. buyer locks a 10 XLM budget into escrow          [on-chain]
 *   3. seller delivers 12 metered micro-services,
 *      each appended to a hash-chained audit log        [off-chain]
 *   4. obligations net: 7.70 XLM gross -> 6.50 XLM net  [off-chain]
 *   5. net settles once via x402 exact, drawn on escrow,
 *      co-signed buyer + desk, facilitator-sponsored    [on-chain]
 *   6. unspent 3.50 XLM refunded to buyer (multisig)    [on-chain]
 *   7. desk issues an Ed25519-signed receipt binding the
 *      audit-chain head + settlement tx hash; verified
 *      locally, including a tamper check                [off-chain]
 *
 * The two failure modes live in their own scripts:
 *   npm run demo:dispute-buyer-gone            (buyer vanishes after delivery)
 *   npm run demo:dispute-seller-underdelivers  (seller delivers only part)
 *
 * If the x402 facilitator leg fails, the demo falls back to a multisig
 * escrow payout for the net amount and says so loudly — it never fakes
 * an x402 settlement. Evidence (tx hashes, receipt) is written to
 * evidence.local.json.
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
import { stroopsToXlm } from "./types.js";

const SCENARIO = "happy-path";
const OUTCOME =
  "buyer confirmed delivery; net settled via x402 co-signed buyer+desk; remainder refunded to buyer";

async function main(): Promise<void> {
  const ctx = await setupOrder(SCENARIO);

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
    `${obligations.length} obligations: gross ${stroopsToXlm(netting.grossStroops)} XLM -> net ${stroopsToXlm(netting.netStroops)} XLM (one payment instead of twelve)`,
  );

  const settlement = await settleNet(ctx, net.amountStroops, [ctx.buyer, ctx.desk], "buyer+desk");
  const refund = await refundRemainder(ctx, net.amountStroops, [ctx.desk, ctx.buyer], "desk+buyer");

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

  writeEvidence("evidence.local.json", ctx, {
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
  });
  console.log("\nNeuralClear loop complete on Stellar testnet ✔");
}

main().catch((err) => {
  console.error("demo failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
