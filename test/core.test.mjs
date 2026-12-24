// Unit tests for the off-chain core: netting math (incl. the dispute-B
// partial amounts), receipt signing/tamper, audit-chain integrity.
// Run with `npm test` (builds first, tests import from dist/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AuditChain } from "../dist/audit-chain.js";
import { netObligations } from "../dist/netting.js";
import { ReceiptSigner, verifyReceipt } from "../dist/receipt.js";

const S = (xlm) => BigInt(Math.round(xlm * 10_000_000));
let seq = 0;
const ob = (payer, payee, xlm) => ({
  id: `ob-${++seq}`, orderId: "test", payer, payee,
  amountStroops: S(xlm), service: "svc", deliveredAt: new Date().toISOString(),
});

test("netting: 12 obligations gross 7.70 net to one 6.50 transfer", () => {
  const services = [0.95, 0.90, 0.85, 0.80, 0.75, 0.70, 0.65, 0.60, 0.90];
  const credits = [0.25, 0.20, 0.15];
  const obs = [
    ...services.map((a) => ob("BUYER", "SELLER", a)),
    ...credits.map((a) => ob("SELLER", "BUYER", a)),
  ];
  const r = netObligations(obs);
  assert.equal(r.grossStroops, S(7.70));
  assert.equal(r.netStroops, S(6.50));
  assert.equal(r.transfers.length, 1);
  assert.equal(r.transfers[0].from, "BUYER");
  assert.equal(r.transfers[0].to, "SELLER");
});

test("netting: dispute-B verified subset gross 4.50 nets to 4.00", () => {
  const obs = [
    ...[0.95, 0.90, 0.85, 0.80, 0.75].map((a) => ob("BUYER", "SELLER", a)),
    ob("SELLER", "BUYER", 0.25),
  ];
  const r = netObligations(obs);
  assert.equal(r.grossStroops, S(4.50));
  assert.equal(r.netStroops, S(4.00));
  assert.equal(r.transfers.length, 1);
});

test("netting: rejects non-positive and self obligations", () => {
  assert.throws(() => netObligations([ob("A", "B", 0)]));
  assert.throws(() => netObligations([ob("A", "A", 1)]));
});

test("receipt: verifies, and 1-stroop tamper is rejected", () => {
  const signer = ReceiptSigner.generate();
  const receipt = signer.sign({
    receiptId: "r1", scenario: "dispute-buyer-gone", outcome: "test",
    batchId: "b1", payer: "BUYER", payee: "SELLER",
    grossStroops: S(7.70), netStroops: S(6.50), obligationsCount: 12,
    auditHeadHash: "ab".repeat(32), txHash: "cd".repeat(32),
    settlementMode: "x402-exact", escrowAccount: "ESCROW",
    escrowFundingTxHash: "ef".repeat(32), escrowRefundTxHash: "12".repeat(32),
    explorerUrl: "https://example.invalid", issuedAt: new Date().toISOString(),
  });
  assert.equal(verifyReceipt(receipt), true);
  const tampered = { ...receipt, payload: { ...receipt.payload, netStroops: receipt.payload.netStroops + 1n } };
  assert.equal(verifyReceipt(tampered), false);
  const relabelled = { ...receipt, payload: { ...receipt.payload, scenario: "happy-path" } };
  assert.equal(verifyReceipt(relabelled), false);
});

test("audit chain: intact verifies, edited entry breaks it", () => {
  const chain = new AuditChain();
  chain.append("delivery", { id: "d1", amountStroops: "9500000" });
  chain.append("dispute.opened", { reason: "buyer-unresponsive-after-delivery" });
  assert.equal(chain.verify(), true);
  chain.entries()[1].data.amountStroops = "9900000"; // forge a bigger delivery
  assert.equal(chain.verify(), false);
});
