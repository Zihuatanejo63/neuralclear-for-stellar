/**
 * Stellar testnet plumbing (new work for Stellar Hacks: Full Orbit).
 *
 * Classic Stellar only — no Soroban contract, no Rust:
 *  - accounts funded by friendbot,
 *  - budget locked in a 2-of-3 multisig escrow account
 *    (signers: buyer, seller, clearing desk; master weight 0,
 *    all thresholds 2, so the desk plus either party can move funds
 *    and nobody can move them alone),
 *  - remainder refunded with a multisig-signed classic payment.
 *
 * The net settlement itself goes through x402 (see x402-settle.ts),
 * drawn on this same escrow account.
 */
import {
  Asset,
  rpc,
  Transaction,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const NETWORK_PASSPHRASE = Networks.TESTNET;

export const horizon = new Horizon.Server(HORIZON_URL);

/**
 * Submits a signed transaction via Soroban RPC sendTransaction and polls
 * getTransaction until it lands. (Horizon's REST submit proved too slow
 * through this network path — >90s with no landing — while RPC answers
 * in seconds. Horizon is still used for reads and final verification.)
 */
async function submitTx(tx: Transaction): Promise<string> {
  const server = new rpc.Server(RPC_URL);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") {
    throw new Error(`RPC sendTransaction rejected tx: ${JSON.stringify(sent.errorResult ?? sent)}`);
  }
  const hash = sent.hash;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const got = await server.getTransaction(hash);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) return hash;
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error(`tx ${hash} failed on-chain`);
    }
  }
  throw new Error(`tx ${hash} not confirmed via RPC after 120s polling`);
}

/** Native XLM as a SEP-41 token (Stellar Asset Contract) on testnet. */
export const NATIVE_SAC_ID = Asset.native().contractId(NETWORK_PASSPHRASE);

export function explorerTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export async function friendbotFund(publicKey: string): Promise<void> {
  const res = await fetch(
    `https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`,
  );
  if (!res.ok) {
    throw new Error(`friendbot failed for ${publicKey}: HTTP ${res.status} ${await res.text()}`);
  }
}

export async function xlmBalance(publicKey: string): Promise<string> {
  const account = await horizon.loadAccount(publicKey);
  const native = account.balances.find((b) => b.asset_type === "native");
  return native ? native.balance : "0";
}

async function submit(
  source: Keypair,
  operations: ReturnType<typeof Operation.payment>[],
  signers: Keypair[],
  memo?: string,
): Promise<string> {
  const account = await horizon.loadAccount(source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const op of operations) builder.addOperation(op);
  if (memo) builder.addMemo(Memo.text(memo));
  const tx = builder.setTimeout(300).build();
  tx.sign(...signers);
  return submitTx(tx);
}

/**
 * Turns a freshly funded account into the 2-of-3 escrow:
 * adds buyer/seller/desk as weight-1 signers, sets all thresholds to 2,
 * and zeroes the master weight so the escrow's own key cannot act alone.
 */
export async function configureEscrow(
  escrow: Keypair,
  parties: { buyer: string; seller: string; desk: string },
): Promise<string> {
  const account = await horizon.loadAccount(escrow.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.setOptions({
        signer: { ed25519PublicKey: parties.buyer, weight: 1 },
      }),
    )
    .addOperation(
      Operation.setOptions({
        signer: { ed25519PublicKey: parties.seller, weight: 1 },
      }),
    )
    .addOperation(
      Operation.setOptions({
        signer: { ed25519PublicKey: parties.desk, weight: 1 },
      }),
    )
    .addOperation(
      Operation.setOptions({
        masterWeight: 0,
        lowThreshold: 2,
        medThreshold: 2,
        highThreshold: 2,
      }),
    )
    .setTimeout(300)
    .build();
  tx.sign(escrow);
  return submitTx(tx);
}

/** Buyer locks the order budget into escrow. Returns the funding tx hash. */
export async function fundEscrow(
  buyer: Keypair,
  escrowPublicKey: string,
  amountXlm: string,
): Promise<string> {
  return submit(
    buyer,
    [
      Operation.payment({
        destination: escrowPublicKey,
        asset: Asset.native(),
        amount: amountXlm,
      }),
    ],
    [buyer],
  );
}

/**
 * Multisig escrow payout: one classic transaction, signed by two of the
 * three escrow signers. Used for the remainder refund (desk + buyer)
 * and available for the dispute path (desk + seller pays the seller).
 */
export async function escrowPayout(
  escrowPublicKey: string,
  payments: { destination: string; amountXlm: string }[],
  signers: [Keypair, Keypair],
): Promise<string> {
  const account = await horizon.loadAccount(escrowPublicKey);
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  });
  for (const p of payments) {
    builder.addOperation(
      Operation.payment({
        destination: p.destination,
        asset: Asset.native(),
        amount: p.amountXlm,
      }),
    );
  }
  const tx = builder.setTimeout(300).build();
  tx.sign(...signers);
  return submitTx(tx);
}

/** Direct classic payment — the documented fallback if x402 is unavailable. */
export async function directPayment(
  from: Keypair,
  destination: string,
  amountXlm: string,
): Promise<string> {
  return submit(
    from,
    [
      Operation.payment({
        destination,
        asset: Asset.native(),
        amount: amountXlm,
      }),
    ],
    [from],
  );
}

/** Independently verify a tx on Horizon: exists and successful === true. */
export async function verifyTxOnHorizon(
  txHash: string,
): Promise<{ successful: boolean; ledger: number }> {
  const tx = await horizon.transactions().transaction(txHash).call();
  return { successful: tx.successful, ledger: tx.ledger_attr };
}

export interface UnauthorizedAttemptResult {
  /** True iff the network rejected the single-signed payout. */
  rejected: boolean;
  /** Horizon result code, e.g. "tx_bad_auth". */
  resultCode: string;
  /** Raw Horizon error detail for the evidence file. */
  detail: string;
}

/**
 * Negative proof: ONE escrow signer alone tries to pay funds out of the
 * 2-of-3 escrow. The transaction is built and signed exactly like a real
 * payout, then submitted to Horizon, which must reject it at ingress
 * with `tx_bad_auth` (signer weight 1 < medium threshold 2). The failed
 * transaction never lands, consumes no sequence number, and moves no
 * funds — the scenario then proceeds with a properly co-signed payout.
 *
 * This is the trust-minimization property judges should check: not the
 * seller, not the buyer, and not even the clearing desk can move escrow
 * funds alone. Only desk + either party (weight 2) can.
 */
export async function attemptSingleSignerPayout(
  escrowPublicKey: string,
  destination: string,
  amountXlm: string,
  loneSigner: Keypair,
): Promise<UnauthorizedAttemptResult> {
  const account = await horizon.loadAccount(escrowPublicKey);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(
      Operation.payment({
        destination,
        asset: Asset.native(),
        amount: amountXlm,
      }),
    )
    .setTimeout(300)
    .build();
  tx.sign(loneSigner); // weight 1 — below the escrow's threshold of 2

  const res = await fetch(`${HORIZON_URL}/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tx: tx.toXDR() }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as {
    hash?: string;
    extras?: { result_codes?: { transaction?: string; operations?: string[] } };
    title?: string;
    detail?: string;
  };
  if (res.ok) {
    // Should be impossible; surface loudly rather than hide it.
    return {
      rejected: false,
      resultCode: "ACCEPTED",
      detail: `single-signed payout was ACCEPTED, tx ${body.hash ?? "unknown"}`,
    };
  }
  const resultCode = body.extras?.result_codes?.transaction ?? `http_${res.status}`;
  return {
    rejected: resultCode === "tx_bad_auth",
    resultCode,
    detail: JSON.stringify(body.extras?.result_codes ?? body),
  };
}
