/**
 * x402 settlement leg (new work for Stellar Hacks: Full Orbit).
 *
 * The net amount settles through the real x402 "exact" scheme on Stellar
 * testnet, via the free public Built-on-Stellar facilitator
 * (OpenZeppelin Channels), which sponsors the network fee.
 *
 * The twist that makes this NeuralClear rather than a plain x402 payment:
 * the payer is not the buyer alone but the 2-of-3 escrow account, and the
 * Soroban authorization entry is co-signed by the buyer AND the clearing
 * desk (two weight-1 signers meeting the escrow's medium threshold of 2).
 * The stock @x402/stellar client signs with a single key, so the payload
 * transaction is assembled here with @stellar/stellar-sdk directly and
 * handed to the facilitator through @x402/core's HTTPFacilitatorClient —
 * same wire format, same facilitator, multisig authorization.
 *
 * Asset: native XLM via its Stellar Asset Contract (SEP-41). Testnet USDC
 * would need a trustline plus a Circle-faucet drip for every fresh demo
 * account; native XLM comes straight from friendbot, so judges can rerun
 * the demo with zero manual steps. The asset is a parameter — pointing
 * `assetContractId` at the testnet USDC SAC is a one-line change.
 */
import {
  authorizeEntry,
  contract,
  Keypair,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { HTTPFacilitatorClient } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { NATIVE_SAC_ID, NETWORK_PASSPHRASE, RPC_URL } from "./stellar.js";

export const FACILITATOR_URL = "https://channels.openzeppelin.com/x402/testnet";
const TESTNET_KEY_GEN_URL = "https://channels.openzeppelin.com/testnet/gen";

export interface X402SettlementResult {
  txHash: string;
  payer: string;
  network: string;
}

/**
 * Facilitator API key: from X402_FACILITATOR_API_KEY if set, otherwise a
 * fresh free testnet key is generated (the testnet generator requires no
 * authentication). The key is never written to disk by this module.
 */
async function facilitatorApiKey(): Promise<string> {
  const fromEnv = process.env.X402_FACILITATOR_API_KEY;
  if (fromEnv) return fromEnv;
  const res = await fetch(TESTNET_KEY_GEN_URL);
  if (!res.ok) {
    throw new Error(`facilitator testnet key generation failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as { apiKey?: string };
  if (!body.apiKey) throw new Error("facilitator key generation returned no apiKey");
  return body.apiKey;
}

/**
 * Settles `amountStroops` from the escrow account to the seller via x402
 * exact, co-signed by `coSigners` (buyer + desk). Throws with the
 * facilitator's exact error if verification or settlement fails — the
 * caller decides whether to fall back; nothing here fakes a settlement.
 */
export async function settleNetViaX402(params: {
  escrowPublicKey: string;
  sellerPublicKey: string;
  amountStroops: bigint;
  coSigners: [Keypair, Keypair];
  assetContractId?: string;
}): Promise<X402SettlementResult> {
  const asset = params.assetContractId ?? NATIVE_SAC_ID;
  const requirements: PaymentRequirements = {
    scheme: "exact",
    network: "stellar:testnet",
    asset,
    amount: params.amountStroops.toString(),
    payTo: params.sellerPublicKey,
    maxTimeoutSeconds: 600,
    extra: { areFeesSponsored: true },
  };

  // Assemble the SEP-41 transfer(escrow -> seller, net) invocation.
  // Simulation records the authorization entry the escrow must sign.
  const tx = await contract.AssembledTransaction.build({
    contractId: asset,
    method: "transfer",
    args: [
      nativeToScVal(params.escrowPublicKey, { type: "address" }),
      nativeToScVal(params.sellerPublicKey, { type: "address" }),
      nativeToScVal(params.amountStroops.toString(), { type: "i128" }),
    ],
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
    parseResultXdr: (result: xdr.ScVal) => result,
  });

  const rpcServer = new rpc.Server(RPC_URL);
  const latest = await rpcServer.getLatestLedger();
  const expiration = latest.sequence + 100; // within maxTimeoutSeconds (600s) at ~5s/ledger; facilitator verify can be slow

  // Soroban account auth requires the signature vector sorted by public
  // key; an unsorted pair fails simulation with Auth/InvalidAction
  // (observed live: buyer+desk happened to sort, desk+seller did not).
  const sortedCoSigners = [...params.coSigners].sort((a, b) =>
    Buffer.compare(a.rawPublicKey(), b.rawPublicKey()),
  );

  // Co-sign the escrow's auth entry with BOTH co-signer keys.
  // (Calling authorizeEntry twice does not accumulate — the second call
  // replaces the first signature — so the credentials' signature vector
  // is built explicitly: a vec of {public_key, signature} maps, the
  // format the host checks against the account's signer weights.
  // Two weight-1 signatures meet the escrow's medium threshold of 2.)
  await tx.signAuthEntries({
    address: params.escrowPublicKey,
    expiration,
    authorizeEntry: async (entry) =>
      authorizeEntry(
        entry,
        async (_preimage, payload) => ({
          signatureScVal: xdr.ScVal.scvVec(
            sortedCoSigners.map((kp) =>
              xdr.ScVal.scvMap([
                  new xdr.ScMapEntry({
                    key: xdr.ScVal.scvSymbol("public_key"),
                    val: xdr.ScVal.scvBytes(kp.rawPublicKey()),
                  }),
                  new xdr.ScMapEntry({
                    key: xdr.ScVal.scvSymbol("signature"),
                    val: xdr.ScVal.scvBytes(kp.sign(Buffer.from(payload))),
                  }),
              ]),
            ),
          ),
        }),
        expiration,
        NETWORK_PASSPHRASE,
      ),
  });
  await tx.simulate();

  const paymentPayload: PaymentPayload = {
    x402Version: 2,
    accepted: requirements,
    payload: { transaction: tx.built!.toXdr() },
  };

  const apiKey = await facilitatorApiKey();
  const facilitator = new HTTPFacilitatorClient({
    url: FACILITATOR_URL,
    // The public testnet facilitator's verify (which simulates) has been
    // observed taking >90s under load; the 90s default timed out live.
    timeoutMs: 240_000,
    createAuthHeaders: async () => ({
      verify: { Authorization: `Bearer ${apiKey}` },
      settle: { Authorization: `Bearer ${apiKey}` },
      supported: { Authorization: `Bearer ${apiKey}` },
    }),
  });

  const verify = await facilitator.verify(paymentPayload, requirements);
  if (!verify.isValid) {
    throw new Error(
      `x402 facilitator verify rejected payment: ${verify.invalidReason ?? "unknown"} ${verify.invalidMessage ?? ""}`.trim(),
    );
  }
  const settle = await facilitator.settle(paymentPayload, requirements);
  if (!settle.success || !settle.transaction) {
    throw new Error(
      `x402 facilitator settle failed: ${settle.errorReason ?? "unknown"} ${settle.errorMessage ?? ""}`.trim(),
    );
  }
  return {
    txHash: settle.transaction,
    payer: settle.payer ?? params.escrowPublicKey,
    network: settle.network,
  };
}
