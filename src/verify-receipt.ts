/**
 * Offline receipt verification: `npm run verify-receipt [evidence-file]`
 * Reads an evidence JSON (default evidence.local.json), rebuilds the signed
 * receipt, and checks the Ed25519 signature. Also proves that flipping
 * one stroop in the payload breaks verification. No network needed.
 */
import { readFileSync } from "node:fs";
import { verifyReceipt, type SignedReceipt } from "./receipt.js";

const file = process.argv[2] ?? "evidence.local.json";
const evidence = JSON.parse(readFileSync(file, "utf8")) as {
  receipt: {
    payload: Record<string, unknown> & { grossStroops: string; netStroops: string };
    signerPublicKeyHex: string;
    signatureBase64: string;
  };
};

const receipt: SignedReceipt = {
  payload: {
    ...evidence.receipt.payload,
    grossStroops: BigInt(evidence.receipt.payload.grossStroops),
    netStroops: BigInt(evidence.receipt.payload.netStroops),
  } as SignedReceipt["payload"],
  signerPublicKeyHex: evidence.receipt.signerPublicKeyHex,
  signatureBase64: evidence.receipt.signatureBase64,
};

const ok = verifyReceipt(receipt);
const tampered: SignedReceipt = {
  ...receipt,
  payload: { ...receipt.payload, netStroops: receipt.payload.netStroops + 1n },
};
const tamperDetected = !verifyReceipt(tampered);

console.log(`evidence file: ${file}`);
console.log(`scenario: ${(evidence.receipt.payload as {scenario?: string}).scenario ?? "(pre-dispute receipt)"}`);
console.log(`receipt signature valid: ${ok}`);
console.log(`tampered receipt rejected: ${tamperDetected}`);
if (!ok || !tamperDetected) process.exit(1);
