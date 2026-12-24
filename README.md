# NeuralClear for Stellar

**x402 lets agents pay. NeuralClear lets agents pay safely** — escrow,
hash-chained metering, netting, dispute resolution, and verifiable
receipts on top of x402 agent payments, running on Stellar testnet.

Built for **Stellar Hacks: Full Orbit** (Stellar Development Foundation,
hosted on DoraHacks).

> ⚠️ **Testnet demonstration.** This is not a production payment product:
> it has no customers and no live volume, and all amounts are testnet XLM
> with no real-world value. Accounts are created fresh and friendbot-funded
> on every demo run.

## The problem: payment finality ≠ commercial finality

x402 gives an agent a way to pay per request, and on Stellar that payment
is fast, cheap, and final. But a payment is not a settlement:

- If the seller never delivers, the buyer has already paid. There is no
  escrow to withhold and no dispute path to invoke.
- If the buyer vanishes after delivery, the seller simply never gets paid.
- Twelve metered micro-deliveries mean twelve payments, unless something
  nets them.
- Afterwards, neither side holds a receipt it can verify against the
  delivery record.

NeuralClear is the clearing layer that sits between the two agents and
the x402 rail: funds are locked before work starts, deliveries are
metered into evidence, obligations are netted, only the net moves — once,
via x402 — and a signed receipt closes the batch. When either side
fails, the same escrow resolves the dispute without trusting the
clearing desk with custody.

## How it works

1. **Escrow first.** The buyer locks an order budget (10 XLM in the
   demos) into a classic Stellar 2-of-3 multisig escrow account
   (signers: buyer, seller, clearing desk; master weight 0; all
   thresholds 2). Nobody — including the desk — can move the funds
   alone; the desk plus either party can. Both dispute demos prove the
   negative on-chain: a single-signed payout attempt is rejected by
   Horizon with `tx_bad_auth`.
2. **Metered delivery.** Each micro-service delivery becomes an
   obligation in a hash-chained audit log, so the delivery record
   cannot be edited after the fact without breaking the chain. Items
   with no delivery entry are not payable.
3. **Netting.** Obligations are netted off-chain: in the happy path,
   12 deliveries (9 services buyer→seller, 3 credits seller→buyer)
   gross 7.70 XLM and net to a single 6.50 XLM obligation. One payment
   moves on-chain instead of twelve.
4. **x402 settlement drawn on escrow.** The net amount settles through
   the real x402 "exact" scheme on Stellar testnet via the free public
   Built-on-Stellar facilitator (OpenZeppelin Channels, fees sponsored).
   The payer is the escrow account itself, and the Soroban authorization
   entry is co-signed by two of the three escrow signers — whichever
   pair the scenario calls for (buyer+desk, desk+seller, or desk+buyer).
   The stock `@x402/stellar` client signs with a single key, so the
   payload is assembled with `@stellar/stellar-sdk` and submitted
   through `@x402/core`'s facilitator client: same wire format,
   multisig auth. (Implementation note found live: Soroban account
   auth requires the signature vector sorted by public key; an unsorted
   pair fails simulation with `Auth/InvalidAction`.)
5. **Refund + signed receipt.** The unspent budget remainder is refunded
   to the buyer with a multisig-signed classic payment — a payment *to*
   the buyer needs no buyer signature, so even a vanished buyer gets
   their remainder back. The desk then issues an Ed25519-signed receipt
   stating the scenario and outcome and binding the parties, gross and
   net amounts, the audit-chain head hash, and the settlement tx hash.
   Anyone can verify it offline; flipping one stroop breaks it.

## Three scenarios, one escrow

| Scenario | What goes wrong | Who co-signs | Result |
|---|---|---|---|
| `npm run demo` | Nothing — buyer confirms delivery | buyer + desk | Net 6.50 XLM to seller via x402, 3.50 refunded |
| `npm run demo:dispute-buyer-gone` | Buyer vanishes after full delivery, never confirms | desk + seller | Desk verifies audit chain; net 6.50 to seller via x402 with **no buyer signature**; 3.50 refunded to the buyer's address |
| `npm run demo:dispute-seller-underdelivers` | Seller delivers 5/9 services, 1/3 credits | desk + buyer | Only verified deliveries paid: gross 4.50 → net 4.00 to seller via x402; 6.00 refunded. 3.20 XLM of unverified items excluded |

Each dispute demo first attempts the theft it is designed to prevent —
the seller alone (buyer-gone) or the desk alone (under-delivery) tries
to withdraw from escrow — and shows Horizon rejecting it with
`tx_bad_auth` before resolving properly. The desk is an adjudicator
with a co-signature, not a custodian.

## How to run

Requires Node ≥ 20. No Stellar CLI, no Rust, no manual faucet steps —
accounts are friendbot-funded automatically, and a free testnet
facilitator API key is generated on the fly (or set
`X402_FACILITATOR_API_KEY` yourself).

```bash
npm install
npm run demo                                # happy path, ~1 minute
npm run demo:dispute-buyer-gone             # buyer vanishes after delivery
npm run demo:dispute-seller-underdelivers   # seller delivers only part
npm test                                    # off-chain unit tests (netting, receipt, audit chain)
npm run verify-receipt                      # offline receipt check (happy path evidence)
npm run verify-receipt -- evidence.dispute-buyer-gone.local.json
```

Each demo prints every transaction hash with a stellar.expert testnet
link, independently re-verifies each tx via Horizon (`successful=true`),
checks balances reconcile, and writes an evidence JSON
(`evidence*.local.json`). Demo keys land in `.keys*.json` (gitignored,
mode 600, testnet only, never printed).

If the x402 facilitator leg ever fails, a demo falls back to a multisig
escrow payout for the net amount, prints the facilitator's exact error,
and records `settlementMode: "direct-payment-fallback"` in the evidence
and receipt. It never fakes an x402 settlement. (Observed live during
development: facilitator verify timing out under load — the client
timeout is set to 240s accordingly — and the unsorted-signature
simulation failure noted above.)

### Asset choice

Settlement uses native XLM via its Stellar Asset Contract (SEP-41).
Testnet USDC is the facilitator's default asset, but every fresh demo
account would need a trustline plus a Circle-faucet drip, which breaks
the one-command rerun. The asset is a parameter
(`assetContractId` in `src/x402-settle.ts`); pointing it at the testnet
USDC SAC (`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`)
is a one-line change for funded accounts.

## Evidence (testnet runs, 2026-12-16)

Fresh accounts and hashes on every rerun; these are one real run of
each scenario. All settlement transactions are x402-exact with the
facilitator's relayer as source account and the fee (11,241 stroops)
sponsored by the facilitator. Every transaction below was independently
verified `successful=true` on Horizon.

### Happy path — buyer + desk

| Step | Transaction |
|---|---|
| Escrow 2-of-3 configured | [`2060d3b7…`](https://stellar.expert/explorer/testnet/tx/2060d3b73e7256f60da388423870140b6f7e227262efa9dbbda9f7db5f05a63e) |
| Buyer locks 10 XLM budget | [`6ab2d30e…`](https://stellar.expert/explorer/testnet/tx/6ab2d30e29e9f2d01f3f9515734f3db626c1ffd7df0e167854aaff9dea2a122c) |
| **Net 6.50 XLM settled via x402 exact** (escrow → seller) | [`4be1e38f…`](https://stellar.expert/explorer/testnet/tx/4be1e38f90f72451124f40941b262025c850460166b32ad388684d747a88edc2) |
| 3.50 XLM remainder refunded (multisig) | [`422fe461…`](https://stellar.expert/explorer/testnet/tx/422fe461c4dc36a07cad100772e4877e5ff622c4ceab75051bf46c59a3abe234) |

Seller 10000 → 10006.5 XLM; buyer 10000 → 9993.49999 XLM.

### Dispute A: buyer gone — desk + seller, no buyer signature

Seller-alone withdrawal attempt rejected by Horizon: `tx_bad_auth`
(single signer weight 1 < threshold 2; the failed tx never lands).

| Step | Transaction |
|---|---|
| Escrow 2-of-3 configured | [`283ca37a…`](https://stellar.expert/explorer/testnet/tx/283ca37acdb40dee8a48fab74d22273b912ce9473da89eca79300a5971698f8f) |
| Buyer locks 10 XLM budget | [`6d2fa613…`](https://stellar.expert/explorer/testnet/tx/6d2fa613886c5e173bbdf2298f354ebd49fb5d9b9c3626773a877d45ca1d6b5b) |
| **Net 6.50 XLM settled via x402 exact** (escrow → seller, desk+seller) | [`bd14f31e…`](https://stellar.expert/explorer/testnet/tx/bd14f31e86fc6f2ac1a32c55e7faad5cd48245b76554fb8cc5dfaf0f6d5b3688) |
| 3.50 XLM remainder refunded to buyer address (desk+seller) | [`de151b99…`](https://stellar.expert/explorer/testnet/tx/de151b993d1fb31c9adb3d4c4574b329d4b80ca5dace22cafcaef97b6294179c) |

Seller 10000 → 10006.5 XLM; buyer 10000 → 9993.49999 XLM — the vanished
buyer still got the unspent remainder back.

### Dispute B: seller under-delivers — desk + buyer, verified work only

Desk-alone withdrawal attempt rejected by Horizon: `tx_bad_auth`.
Verified math: services 4.25 − credit 0.25 = gross 4.50 → net 4.00 to
seller; refund 10.00 − 4.00 = 6.00 to buyer; 3.20 XLM of promised but
undelivered items excluded for lack of delivery evidence.

| Step | Transaction |
|---|---|
| Escrow 2-of-3 configured | [`5a4ba4ec…`](https://stellar.expert/explorer/testnet/tx/5a4ba4ec8232a05d8f5c32485b2372dd0a64ba8b9995490aaf845b57f57897b3) |
| Buyer locks 10 XLM budget | [`5bac8b14…`](https://stellar.expert/explorer/testnet/tx/5bac8b144ae924a653d036b14202b24fb62b8fb23c89713e244641a90d61a706) |
| **Net 4.00 XLM settled via x402 exact** (escrow → seller, desk+buyer) | [`20fe889e…`](https://stellar.expert/explorer/testnet/tx/20fe889ecb8aefc92899df0e7426d62405f907b3d81e5292d7a4ae42dafa2302) |
| 6.00 XLM refunded to buyer (multisig) | [`3e25bac2…`](https://stellar.expert/explorer/testnet/tx/3e25bac226d4d800ca72dfb4631b884674c8329fe55c88f645d7053d95d68e20) |

Seller 10000 → 10004 XLM; buyer 10000 → 9995.99999 XLM.

## Code map

| File | What |
|---|---|
| `src/demo.ts` | Happy-path scenario |
| `src/dispute-buyer-gone.ts` | Dispute A: buyer vanishes; desk+seller resolve |
| `src/dispute-seller-underdelivers.ts` | Dispute B: partial delivery; desk+buyer resolve |
| `src/common.ts` | Shared scenario plumbing (setup, metering, settle, refund, receipt, evidence) |
| `src/stellar.ts` | Accounts, friendbot, 2-of-3 escrow, multisig payout, single-signer negative proof, Horizon verification |
| `src/x402-settle.ts` | x402 exact settlement drawn on escrow, co-signed auth entry, facilitator client |
| `src/audit-chain.ts` | Hash-chained delivery/audit log |
| `src/netting.ts` | Obligation netting engine (gross → minimal net transfers) |
| `src/receipt.ts` | Ed25519-signed settlement receipts + verification |
| `src/canonical.ts` | Deterministic JSON for hashing/signing |
| `src/types.ts` | Obligation/netting types, stroop formatting |
| `src/verify-receipt.ts` | Offline receipt verification CLI |
| `test/core.test.mjs` | Unit tests: netting math, receipt tamper, audit-chain integrity |

## Honest disclosure: reused vs new

Only work done during the submission period is scored, so, plainly:

- **Reused/adapted from the author's earlier Concordium hackathon entry**
  (NeuralClear for Trusted Agents, Nov 2026): `canonical.ts` (verbatim),
  `audit-chain.ts`, `netting.ts`, `receipt.ts`, and the obligation model
  in `types.ts` — adapted here from microCCD to stroops and re-pointed at
  Stellar accounts/escrow. Each file header says so.
- **New for Full Orbit:** everything Stellar — `stellar.ts` (classic
  multisig escrow + negative proof), `x402-settle.ts` (x402 exact
  settlement co-signed by two escrow signers, which the stock client
  cannot do), `common.ts`, the three scenario scripts,
  `verify-receipt.ts`, the tests, and this README.

## Not yet done

- Optional 2-minute demo video.
- Testnet USDC settlement variant for pre-funded accounts.
