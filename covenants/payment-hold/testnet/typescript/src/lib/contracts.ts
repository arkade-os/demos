import {
  ArkAddress,
  type Arkade,
  arkade,
  ASSET_CARRIER_SATS,
  asset,
  CSVMultisigTapscript,
  scriptFromTapLeafScript,
} from "@arkade-os/sdk";
import assetPaymentHoldDebug from "../../contracts/asset_payment_hold.debug.json" with { type: "json" };
import assetPaymentHoldArtifact from "../../contracts/asset_payment_hold.json" with { type: "json" };
import paymentHoldDebug from "../../contracts/payment_hold.debug.json" with { type: "json" };
import paymentHoldArtifact from "../../contracts/payment_hold.json" with { type: "json" };
import type { HoldTerms } from "./terms.ts";

/** Minimum satoshis for a standard Taproot VTXO output (and asset carrier floor). */
export const DUST_SATS = BigInt(ASSET_CARRIER_SATS);

/**
 * Carrier satoshis locked alongside an Arkade Asset hold (2 * DUST = 660 sats).
 * Pre-funding two dust units lets partial captures pay 330 sats to the merchant's
 * captured-asset output and 330 sats to the customer's remainder-asset output in a
 * single-input transaction with zero external satoshi inputs required from the merchant.
 */
export const ASSET_HOLD_CARRIER_SATS = DUST_SATS * 2n;

export const PAYMENT_HOLD_PROGRAM = arkade.programFromArtifact(
  paymentHoldArtifact as unknown as arkade.CompilerArtifact,
  {
    singleOperatorKey: true,
    debug: paymentHoldDebug as unknown as arkade.ContractDebugInfo,
  },
);

export const ASSET_PAYMENT_HOLD_PROGRAM = arkade.programFromArtifact(
  assetPaymentHoldArtifact as unknown as arkade.CompilerArtifact,
  {
    singleOperatorKey: true,
    debug: assetPaymentHoldDebug as unknown as arkade.ContractDebugInfo,
  },
);

export type HoldContract = ReturnType<Arkade["contract"]>;

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hexStr: string): Uint8Array {
  const clean = hexStr.startsWith("0x") ? hexStr.slice(2) : hexStr;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: "${hexStr}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function randomOrderId(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Guarantee non-zero 32-byte order ID
  if (bytes.every((b) => b === 0)) bytes[31] = 1;
  return bytesToHex(bytes);
}

/** Extract the 32-byte Taproot witness program (`vtxoTaprootKey`) from an Ark address. */
export function extractTaprootProgram(arkAddress: string): Uint8Array {
  const decoded = ArkAddress.decode(arkAddress);
  if (decoded.vtxoTaprootKey.length !== 32) {
    throw new Error(`Expected 32-byte Taproot witness program for ${arkAddress}`);
  }
  return decoded.vtxoTaprootKey;
}

/**
 * Convert a 68-hex-char Arkade Asset ID into the flattened `AssetId` struct fields
 * expected by `AssetPaymentHold`.
 *
 * Note: `OP_INSPECTINASSETLOOKUP` / `OP_INSPECTOUTASSETLOOKUP` compare against Go's
 * internal `chainhash.Hash` byte order (reversed relative to display/serialized txid).
 */
export function encodeAssetHoldArgs(assetIdStr: string): {
  "holdAsset.txid": Uint8Array;
  "holdAsset.gidx": bigint;
} {
  const parsed = asset.AssetId.fromString(assetIdStr);
  const reversedTxid = parsed.txid.slice().reverse();
  return {
    "holdAsset.txid": reversedTxid,
    "holdAsset.gidx": BigInt(parsed.groupIndex),
  };
}

/** Instantiate the concrete `PaymentHold` or `AssetPaymentHold` contract for `terms`. */
export function instantiateHoldContract(ark: Arkade, terms: HoldTerms): HoldContract {
  const orderId = hexToBytes(terms.orderId);
  if (orderId.length !== 32 || orderId.every((b) => b === 0)) {
    throw new Error("orderId must be a non-zero 32-byte hex value");
  }
  const merchantPubkey = hexToBytes(terms.merchantPubkey);
  const customerPubkey = hexToBytes(terms.customerPubkey);
  if (merchantPubkey.length !== 32) throw new Error("merchantPubkey must be 32 bytes (x-only)");
  if (customerPubkey.length !== 32) throw new Error("customerPubkey must be 32 bytes (x-only)");

  const merchantProgram = extractTaprootProgram(terms.merchantAddress);
  const customerProgram = extractTaprootProgram(terms.customerAddress);

  if (terms.kind === "btc") {
    return ark.contract(PAYMENT_HOLD_PROGRAM, {
      orderId,
      merchantPubkey,
      customerPubkey,
      merchantProgram,
      customerProgram,
      releaseTime: terms.releaseTime,
    });
  }

  if (!terms.assetId) {
    throw new Error("Asset hold requires `assetId`");
  }
  return ark.contract(ASSET_PAYMENT_HOLD_PROGRAM, {
    orderId,
    ...encodeAssetHoldArgs(terms.assetId),
    merchantPubkey,
    customerPubkey,
    merchantProgram,
    customerProgram,
    releaseTime: terms.releaseTime,
  });
}

/**
 * Inspect a compiled hold contract's Taproot tree to verify its operator-independent
 * unilateral exit guarantees without trusting any server:
 * - Every CSV (operator-free) leaf is keyed exclusively to `customerPubkey`.
 * - `merchantPubkey` has zero operator-free leaves and cannot sweep an unsettled hold on L1.
 */
export function inspectTapTreeExitSecurity(
  contract: HoldContract,
  customerPubkeyHex: string,
  merchantPubkeyHex: string,
): {
  exitLeafCount: number;
  customerControlsAllExits: boolean;
  merchantHasAnyUnilateralLeaf: boolean;
  csvTimelock: { type: "blocks" | "seconds"; value: bigint } | null;
} {
  const customerKey = hexToBytes(customerPubkeyHex);
  const merchantKey = hexToBytes(merchantPubkeyHex);
  const exitLeaves = contract.vtxoScript.exitPaths();

  let customerControlsAllExits = exitLeaves.length > 0;
  let merchantHasAnyUnilateralLeaf = false;
  let csvTimelock: { type: "blocks" | "seconds"; value: bigint } | null = null;

  for (const decoded of exitLeaves) {
    csvTimelock = decoded.params.timelock;
    const pubkeys = decoded.params.pubkeys;
    if (pubkeys.length !== 1 || !equalBytes(pubkeys[0]!, customerKey)) {
      customerControlsAllExits = false;
    }
    if (pubkeys.some((pk) => equalBytes(pk, merchantKey))) {
      merchantHasAnyUnilateralLeaf = true;
    }
  }

  // Also scan every leaf in the taptree for any non-operator leaf containing merchantPubkey
  const operatorXOnly = ArkAddress.decode(contract.address).serverPubKey;
  for (const fn of contract.vtxoScript.compiled) {
    const usesOperatorOrTweak =
      fn.def.tapscript.signers.some((s) => typeof s !== "string") ||
      fn.signerKeys.some((pk) => equalBytes(pk, operatorXOnly));
    if (!usesOperatorOrTweak && fn.signerKeys.some((pk) => equalBytes(pk, merchantKey))) {
      merchantHasAnyUnilateralLeaf = true;
    }
  }

  return {
    exitLeafCount: exitLeaves.length,
    customerControlsAllExits,
    merchantHasAnyUnilateralLeaf,
    csvTimelock,
  };
}

export type SpendFailureCategory = "covenant" | "signature" | "timelock" | "other";

export interface ClassifiedSpendFailure {
  category: SpendFailureCategory;
  rawMessage: string;
  opcode?: string;
  /** All `require(..., "message")` annotations present on the function's source map (for diagnostics). */
  sourceMessages: string[];
}

/**
 * Classify a rejected spend error so tests and gateway callers strictly distinguish genuine
 * contract refusals (Arkade Script covenant failure or missing Tapscript signature) from
 * unrelated infrastructure/setup errors like `missing prevout tx` or network timeouts.
 */
export function classifySpendFailure(
  error: unknown,
  fn?: { def: arkade.ArkadeFunction },
): ClassifiedSpendFailure {
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (
    rawMessage.includes("missing prevout tx") ||
    rawMessage.includes("PrevTxUnavailableError") ||
    rawMessage.includes("fetch failed") ||
    rawMessage.includes("ECONNREFUSED")
  ) {
    return { category: "other", rawMessage, sourceMessages: [] };
  }

  if (rawMessage.includes("failed to execute arkade script")) {
    const opcodeMatch = rawMessage.match(/opcode=([A-Z0-9_]+)/i) ?? rawMessage.match(/(OP_[A-Z0-9_]+)/);
    const opcode = opcodeMatch?.[1];
    const sourceMessages = (fn?.def.arkadeScript?.sourceMap ?? [])
      .map((r) => r.message)
      .filter((m): m is string => Boolean(m));
    return {
      category: "covenant",
      rawMessage,
      opcode,
      sourceMessages,
    };
  }

  if (
    rawMessage.includes("missing signature") ||
    rawMessage.includes("missing tapscript spend sig") ||
    rawMessage.includes("invalid signature") ||
    rawMessage.includes("signature verification failed") ||
    rawMessage.includes("failed to verify signature") ||
    rawMessage.includes("failed to verify tapscript") ||
    rawMessage.includes("external leaf signatures are required") ||
    rawMessage.includes("schnorr signature") ||
    rawMessage.includes("invalid schnorr") ||
    rawMessage.includes("tapscript spend sig") ||
    rawMessage.includes("No taproot scripts signed") ||
    rawMessage.includes("finalize/taproot: empty witness")
  ) {
    return { category: "signature", rawMessage, sourceMessages: [] };
  }

  if (
    rawMessage.includes("CSV leaves require an aged onchain output") ||
    rawMessage.includes("non-BIP68-final") ||
    rawMessage.includes("locktime")
  ) {
    return { category: "timelock", rawMessage, sourceMessages: [] };
  }

  return { category: "other", rawMessage, sourceMessages: [] };
}

/**
 * Assert that a forbidden spend fails specifically because the contract/operator refused it
 * under `expectedCategory` ("covenant" or "signature"). Any other failure (e.g. missing prevout,
 * insufficient inputs, network error) is rethrown so false-positive tamper checks cannot pass.
 */
export async function assertContractRefusal(
  attempt: Promise<unknown>,
  expectedCategory: "covenant" | "signature",
  description: string,
  options?: {
    fn?: { def: arkade.ArkadeFunction };
    expectedOpcode?: string;
  },
): Promise<ClassifiedSpendFailure> {
  let caught: unknown;
  let resolved = false;
  try {
    await attempt;
    resolved = true;
  } catch (err) {
    caught = err;
  }

  if (resolved) {
    throw new Error(
      `Expected forbidden spend (${description}) to be refused (${expectedCategory}), but it SUCCEEDED`,
    );
  }

  const classified = classifySpendFailure(caught, options?.fn);
  if (classified.category !== expectedCategory) {
    throw new Error(
      `Forbidden spend (${description}) failed for unexpected reason [${classified.category}] instead of [${expectedCategory}]: ${classified.rawMessage}`,
      { cause: caught },
    );
  }
  if (options?.expectedOpcode && classified.opcode !== options.expectedOpcode) {
    throw new Error(
      `Forbidden spend (${description}) failed at opcode [${classified.opcode ?? "unknown"}] instead of expected [${options.expectedOpcode}]: ${classified.rawMessage}`,
      { cause: caught },
    );
  }
  return classified;
}
