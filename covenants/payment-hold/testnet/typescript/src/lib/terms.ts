import {
  ArkAddress,
  type Arkade,
  asset,
  Extension,
  type ExtensionPacket,
  type IndexerProvider,
  Transaction,
} from "@arkade-os/sdk";
import {
  ASSET_HOLD_CARRIER_SATS,
  bytesToHex,
  DUST_SATS,
  equalBytes,
  hexToBytes,
  type HoldContract,
  inspectTapTreeExitSecurity,
  instantiateHoldContract,
  randomOrderId,
} from "./contracts.ts";

export type HoldCurrencyKind = "btc" | "asset";

/** Custom Arkade Extension TLV packet type carrying self-describing payment hold terms. */
export const HOLD_TERMS_PACKET_TYPE = 0x50;
const HOLD_TERMS_WIRE_VERSION = 1;

const FLAG_IS_ASSET = 1 << 0;
const FLAG_HAS_DESCRIPTION = 1 << 1;
const FLAG_HAS_TICKER = 1 << 2;

export interface HoldTerms {
  kind: HoldCurrencyKind;
  /** 32-byte non-zero hex identifier isolating this checkout's Taproot address. */
  orderId: string;
  /** Maximum authorized hold amount (satoshis for BTC; base units for Arkade Assets). */
  holdAmount: bigint;
  /** Carrier satoshis locked alongside an asset hold (`0n` for BTC, `660n` for Asset holds). */
  carrierSats: bigint;
  /** 68-hex-char Arkade Asset ID when `kind === "asset"`. */
  assetId?: string;
  /** Optional display metadata for UI formatting (not part of script derivation). */
  assetTicker?: string;
  assetDecimals?: number;
  /** 64-hex-char x-only public key of the merchant / gateway signer. */
  merchantPubkey: string;
  /** 64-hex-char x-only public key of the customer signer (and sole unilateral exit key). */
  customerPubkey: string;
  /** Merchant's payout Ark address (`tark1...` / `ark1...`). */
  merchantAddress: string;
  /** Customer's remainder / void / reclaim Ark address (`tark1...` / `ark1...`). */
  customerAddress: string;
  /** Unix timestamp in seconds when `reclaim()` unlocks for the customer. */
  releaseTime: bigint;
  /** Optional human-readable order label (UTF-8, max 96 bytes on wire). */
  description?: string;
}

/**
 * Merchant-created checkout offer before a customer wallet connects.
 * Once a customer binds their `customerPubkey` and `customerAddress`, it becomes full `HoldTerms`.
 */
export interface CheckoutOffer {
  kind: HoldCurrencyKind;
  orderId: string;
  holdAmount: bigint;
  carrierSats: bigint;
  assetId?: string;
  assetTicker?: string;
  assetDecimals?: number;
  merchantPubkey: string;
  merchantAddress: string;
  /** Either an explicit `releaseTime` (Unix seconds) or a relative `holdDurationSeconds`. */
  releaseTime: bigint;
  description?: string;
}

const MAX_RELEASE_TIME_UNIX_SEC = 253_402_300_799n; // 9999-12-31T23:59:59Z
const MAX_ASSET_DECIMALS = 18;

function validateAssetDecimals(decimals: number | undefined): number {
  const resolved = decimals ?? 0;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > MAX_ASSET_DECIMALS) {
    throw new Error(`assetDecimals must be an integer between 0 and ${MAX_ASSET_DECIMALS}`);
  }
  return resolved;
}

function validateReleaseTime(releaseTime: bigint): void {
  if (releaseTime <= 0n || releaseTime > MAX_RELEASE_TIME_UNIX_SEC) {
    throw new Error(
      `HoldTerms.releaseTime (${releaseTime}) must be between 1 and ${MAX_RELEASE_TIME_UNIX_SEC}`,
    );
  }
}

export function createCheckoutOffer(params: {
  kind: HoldCurrencyKind;
  holdAmount: bigint;
  merchantPubkey: string;
  merchantAddress: string;
  releaseTime?: bigint;
  holdDurationSeconds?: number;
  orderId?: string;
  assetId?: string;
  assetTicker?: string;
  assetDecimals?: number;
  carrierSats?: bigint;
  description?: string;
}): CheckoutOffer {
  const kind = params.kind;
  if (kind === "btc" && params.holdAmount < DUST_SATS) {
    throw new Error(`BTC holdAmount (${params.holdAmount}) must be at least ${DUST_SATS} sats`);
  }
  let resolvedDecimals: number | undefined;
  const resolvedCarrier = kind === "asset" ? (params.carrierSats ?? ASSET_HOLD_CARRIER_SATS) : 0n;
  if (kind === "asset") {
    if (!params.assetId) throw new Error("Asset checkout offer requires assetId");
    asset.AssetId.fromString(params.assetId);
    if (params.holdAmount <= 0n) throw new Error("Asset holdAmount must be positive");
    resolvedDecimals = validateAssetDecimals(params.assetDecimals);
    if (resolvedCarrier < ASSET_HOLD_CARRIER_SATS) {
      throw new Error(
        `Asset carrierSats (${resolvedCarrier}) must be >= ${ASSET_HOLD_CARRIER_SATS} sats to support partial capture`,
      );
    }
  }
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const releaseTime =
    params.releaseTime ?? nowSec + BigInt(Math.max(1, params.holdDurationSeconds ?? 300));
  validateReleaseTime(releaseTime);

  return {
    kind,
    orderId: params.orderId ?? randomOrderId(),
    holdAmount: params.holdAmount,
    carrierSats: resolvedCarrier,
    assetId: kind === "asset" ? params.assetId : undefined,
    assetTicker: kind === "asset" ? params.assetTicker : undefined,
    assetDecimals: resolvedDecimals,
    merchantPubkey: params.merchantPubkey.toLowerCase(),
    merchantAddress: params.merchantAddress,
    releaseTime,
    description: params.description,
  };
}

/** Bind a customer's x-only public key and payout Ark address to a merchant's `CheckoutOffer`. */
export function bindCustomerToOffer(
  offer: CheckoutOffer,
  customer: { customerPubkey: string; customerAddress: string },
): HoldTerms {
  const terms: HoldTerms = {
    kind: offer.kind,
    orderId: offer.orderId.toLowerCase(),
    holdAmount: offer.holdAmount,
    carrierSats: offer.kind === "asset" ? offer.carrierSats : 0n,
    assetId: offer.assetId,
    assetTicker: offer.assetTicker,
    assetDecimals: offer.assetDecimals,
    merchantPubkey: offer.merchantPubkey.toLowerCase(),
    customerPubkey: customer.customerPubkey.toLowerCase(),
    merchantAddress: offer.merchantAddress,
    customerAddress: customer.customerAddress,
    releaseTime: offer.releaseTime,
    description: offer.description,
  };
  validateHoldTerms(terms);
  return terms;
}

export function validateHoldTerms(terms: HoldTerms): void {
  const orderBytes = hexToBytes(terms.orderId);
  if (orderBytes.length !== 32 || orderBytes.every((b) => b === 0)) {
    throw new Error("HoldTerms.orderId must be a non-zero 32-byte hex string");
  }
  if (hexToBytes(terms.merchantPubkey).length !== 32) {
    throw new Error("HoldTerms.merchantPubkey must be 32-byte x-only hex");
  }
  if (hexToBytes(terms.customerPubkey).length !== 32) {
    throw new Error("HoldTerms.customerPubkey must be 32-byte x-only hex");
  }
  const mAddr = ArkAddress.decode(terms.merchantAddress);
  const cAddr = ArkAddress.decode(terms.customerAddress);
  if (mAddr.hrp !== cAddr.hrp || !equalBytes(mAddr.serverPubKey, cAddr.serverPubKey)) {
    throw new Error("Merchant and customer Ark addresses must target the same operator/network");
  }
  validateReleaseTime(terms.releaseTime);
  if (terms.kind === "btc") {
    if (terms.holdAmount < DUST_SATS) {
      throw new Error(`BTC holdAmount must be >= ${DUST_SATS} sats`);
    }
  } else {
    if (!terms.assetId) throw new Error("Asset hold requires assetId");
    asset.AssetId.fromString(terms.assetId);
    if (terms.holdAmount <= 0n) throw new Error("Asset holdAmount must be > 0");
    validateAssetDecimals(terms.assetDecimals);
    if (terms.carrierSats < ASSET_HOLD_CARRIER_SATS) {
      throw new Error(
        `Asset carrierSats (${terms.carrierSats}) must be >= ${ASSET_HOLD_CARRIER_SATS} sats`,
      );
    }
  }
}

function writeU64BE(buf: Uint8Array, offset: number, value: bigint): number {
  if (value < 0n || value > 0xffffffffffffffffn) {
    throw new Error(`uint64 out of range: ${value}`);
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setBigUint64(offset, value, false);
  return offset + 8;
}

function readU64BE(buf: Uint8Array, offset: number): [bigint, number] {
  if (offset + 8 > buf.length) throw new Error("Unexpected EOF reading uint64");
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return [view.getBigUint64(offset, false), offset + 8];
}

/**
 * Compact binary encoding of `HoldTerms` (~222-290 bytes) suitable for an Arkade `Extension`
 * TLV output (`type = 0x50`), QR codes, and shareable URLs.
 */
export function encodeHoldTerms(terms: HoldTerms): Uint8Array {
  validateHoldTerms(terms);
  const mAddr = ArkAddress.decode(terms.merchantAddress);
  const cAddr = ArkAddress.decode(terms.customerAddress);
  const hrpCode = mAddr.hrp === "ark" ? 0 : 1;

  const encoder = new TextEncoder();
  const descBytes = terms.description ? encoder.encode(terms.description).slice(0, 96) : new Uint8Array(0);
  const tickerBytes =
    terms.kind === "asset" && terms.assetTicker
      ? encoder.encode(terms.assetTicker).slice(0, 16)
      : new Uint8Array(0);
  const assetBytes =
    terms.kind === "asset" && terms.assetId
      ? asset.AssetId.fromString(terms.assetId).serialize()
      : new Uint8Array(0);

  let flags = 0;
  if (terms.kind === "asset") flags |= FLAG_IS_ASSET;
  if (descBytes.length > 0) flags |= FLAG_HAS_DESCRIPTION;
  if (tickerBytes.length > 0) flags |= FLAG_HAS_TICKER;

  const totalLen =
    2 + // version + flags
    32 + // orderId
    8 + // holdAmount
    8 + // carrierSats
    8 + // releaseTime
    32 + // merchantPubkey
    32 + // customerPubkey
    1 + // hrpCode
    32 + // serverPubKey
    1 + // merchantAddr version
    32 + // merchantProgram
    1 + // customerAddr version
    32 + // customerProgram
    (terms.kind === "asset" ? 34 + 1 + (tickerBytes.length > 0 ? 1 + tickerBytes.length : 0) : 0) +
    (descBytes.length > 0 ? 1 + descBytes.length : 0);

  const out = new Uint8Array(totalLen);
  let pos = 0;
  out[pos++] = HOLD_TERMS_WIRE_VERSION;
  out[pos++] = flags;

  out.set(hexToBytes(terms.orderId), pos);
  pos += 32;
  pos = writeU64BE(out, pos, terms.holdAmount);
  pos = writeU64BE(out, pos, terms.kind === "asset" ? terms.carrierSats : 0n);
  pos = writeU64BE(out, pos, terms.releaseTime);

  out.set(hexToBytes(terms.merchantPubkey), pos);
  pos += 32;
  out.set(hexToBytes(terms.customerPubkey), pos);
  pos += 32;

  out[pos++] = hrpCode;
  out.set(mAddr.serverPubKey, pos);
  pos += 32;

  out[pos++] = mAddr.version;
  out.set(mAddr.vtxoTaprootKey, pos);
  pos += 32;

  out[pos++] = cAddr.version;
  out.set(cAddr.vtxoTaprootKey, pos);
  pos += 32;

  if (terms.kind === "asset") {
    out.set(assetBytes, pos);
    pos += 34;
    out[pos++] = Math.max(0, Math.min(255, terms.assetDecimals ?? 0));
    if (tickerBytes.length > 0) {
      out[pos++] = tickerBytes.length;
      out.set(tickerBytes, pos);
      pos += tickerBytes.length;
    }
  }

  if (descBytes.length > 0) {
    out[pos++] = descBytes.length;
    out.set(descBytes, pos);
    pos += descBytes.length;
  }

  return out;
}

export function decodeHoldTerms(bytes: Uint8Array): HoldTerms {
  if (bytes.length < 221) {
    throw new Error(`HoldTerms payload too short (${bytes.length} bytes)`);
  }
  let pos = 0;
  const version = bytes[pos++]!;
  if (version !== HOLD_TERMS_WIRE_VERSION) {
    throw new Error(`Unsupported HoldTerms wire version: ${version}`);
  }
  const flags = bytes[pos++]!;
  const isAsset = (flags & FLAG_IS_ASSET) !== 0;
  const hasDesc = (flags & FLAG_HAS_DESCRIPTION) !== 0;
  const hasTicker = (flags & FLAG_HAS_TICKER) !== 0;

  const orderId = bytesToHex(bytes.subarray(pos, pos + 32));
  pos += 32;

  let holdAmount: bigint;
  let carrierSats: bigint;
  let releaseTime: bigint;
  [holdAmount, pos] = readU64BE(bytes, pos);
  [carrierSats, pos] = readU64BE(bytes, pos);
  [releaseTime, pos] = readU64BE(bytes, pos);

  const merchantPubkey = bytesToHex(bytes.subarray(pos, pos + 32));
  pos += 32;
  const customerPubkey = bytesToHex(bytes.subarray(pos, pos + 32));
  pos += 32;

  const hrpCode = bytes[pos++]!;
  const hrp = hrpCode === 0 ? "ark" : "tark";
  const serverPubKey = bytes.subarray(pos, pos + 32);
  pos += 32;

  const merchantVersion = bytes[pos++]!;
  const merchantProgram = bytes.subarray(pos, pos + 32);
  pos += 32;

  const customerVersion = bytes[pos++]!;
  const customerProgram = bytes.subarray(pos, pos + 32);
  pos += 32;

  const merchantAddress = new ArkAddress(
    serverPubKey,
    merchantProgram,
    hrp,
    merchantVersion,
  ).encode();
  const customerAddress = new ArkAddress(
    serverPubKey,
    customerProgram,
    hrp,
    customerVersion,
  ).encode();

  const decoder = new TextDecoder();
  let assetId: string | undefined;
  let assetDecimals: number | undefined;
  let assetTicker: string | undefined;

  if (isAsset) {
    if (pos + 35 > bytes.length) throw new Error("Truncated asset HoldTerms payload");
    assetId = asset.AssetId.fromBytes(bytes.subarray(pos, pos + 34)).toString();
    pos += 34;
    assetDecimals = bytes[pos++]!;
    if (hasTicker) {
      const tLen = bytes[pos++]!;
      if (pos + tLen > bytes.length) throw new Error("Truncated ticker in HoldTerms payload");
      assetTicker = decoder.decode(bytes.subarray(pos, pos + tLen));
      pos += tLen;
    }
  }

  let description: string | undefined;
  if (hasDesc) {
    if (pos + 1 > bytes.length) throw new Error("Truncated description length");
    const dLen = bytes[pos++]!;
    if (pos + dLen > bytes.length) throw new Error("Truncated description in HoldTerms payload");
    description = decoder.decode(bytes.subarray(pos, pos + dLen));
    pos += dLen;
  }

  const terms: HoldTerms = {
    kind: isAsset ? "asset" : "btc",
    orderId,
    holdAmount,
    carrierSats: isAsset ? carrierSats : 0n,
    ...(isAsset && assetId ? { assetId } : {}),
    ...(isAsset && assetDecimals !== undefined ? { assetDecimals } : {}),
    ...(isAsset && assetTicker ? { assetTicker } : {}),
    merchantPubkey,
    customerPubkey,
    merchantAddress,
    customerAddress,
    releaseTime,
    ...(description ? { description } : {}),
  };
  validateHoldTerms(terms);
  return terms;
}

/** Arkade `ExtensionPacket` wrapper so `HoldTerms` rides inside the funding tx's `ARK` OP_RETURN. */
export class HoldTermsPacket implements ExtensionPacket {
  readonly terms: HoldTerms;

  constructor(terms: HoldTerms) {
    validateHoldTerms(terms);
    this.terms = terms;
  }

  type(): number {
    return HOLD_TERMS_PACKET_TYPE;
  }

  serialize(): Uint8Array {
    return encodeHoldTerms(this.terms);
  }

  static fromTx(tx: Transaction): HoldTerms | null {
    try {
      const ext = Extension.fromTx(tx);
      const pkt = ext.getPacketByType(HOLD_TERMS_PACKET_TYPE);
      if (!pkt) return null;
      return decodeHoldTerms(pkt.serialize());
    } catch {
      return null;
    }
  }
}

export function encodeCheckoutOfferUri(offer: CheckoutOffer, baseUrl?: string): string {
  const json = JSON.stringify({
    v: 1,
    kind: offer.kind,
    orderId: offer.orderId,
    holdAmount: offer.holdAmount.toString(),
    carrierSats: offer.carrierSats.toString(),
    assetId: offer.assetId,
    assetTicker: offer.assetTicker,
    assetDecimals: offer.assetDecimals,
    merchantPubkey: offer.merchantPubkey,
    merchantAddress: offer.merchantAddress,
    releaseTime: offer.releaseTime.toString(),
    description: offer.description,
  });
  const encoded = bytesToBase64Url(new TextEncoder().encode(json));
  if (!baseUrl) return `arkade-hold://checkout/${encoded}`;
  const cleanBase = baseUrl.split("#")[0]!;
  return `${cleanBase}#checkout=${encoded}`;
}

export function decodeCheckoutOfferUri(input: string): CheckoutOffer {
  let token = input.trim();
  const hashIdx = token.indexOf("#checkout=");
  if (hashIdx >= 0) {
    token = token.slice(hashIdx + "#checkout=".length);
  } else if (token.startsWith("arkade-hold://checkout/")) {
    token = token.slice("arkade-hold://checkout/".length);
  }
  const raw = JSON.parse(new TextDecoder().decode(base64UrlToBytes(token))) as Record<
    string,
    unknown
  >;
  const kind = raw.kind === "asset" ? "asset" : "btc";
  const parsedDecimals =
    raw.assetDecimals === undefined
      ? undefined
      : typeof raw.assetDecimals === "number"
        ? raw.assetDecimals
        : Number.NaN;
  return createCheckoutOffer({
    kind,
    orderId: String(raw.orderId),
    holdAmount: BigInt(String(raw.holdAmount)),
    carrierSats: raw.carrierSats !== undefined ? BigInt(String(raw.carrierSats)) : undefined,
    assetId: typeof raw.assetId === "string" ? raw.assetId : undefined,
    assetTicker: typeof raw.assetTicker === "string" ? raw.assetTicker : undefined,
    assetDecimals: parsedDecimals,
    merchantPubkey: String(raw.merchantPubkey),
    merchantAddress: String(raw.merchantAddress),
    releaseTime: BigInt(String(raw.releaseTime)),
    description: typeof raw.description === "string" ? raw.description : undefined,
  });
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function base64ToBytes(str: string): Uint8Array {
  const binary = atob(str);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export interface VerifiedHoldDerivation {
  contract: HoldContract;
  address: string;
  pkScriptHex: string;
  exitSecurity: ReturnType<typeof inspectTapTreeExitSecurity>;
}

/**
 * Independently verify `HoldTerms`, derive the deterministic Taproot contract address, and
 * verify that the unilateral exit leaf belongs exclusively to `customerPubkey`.
 */
export function verifyAndDeriveHold(
  ark: Arkade,
  terms: HoldTerms,
  expectedOffer?: CheckoutOffer,
): VerifiedHoldDerivation {
  validateHoldTerms(terms);

  if (expectedOffer) {
    if (terms.kind !== expectedOffer.kind) {
      throw new Error(`Hold kind mismatch: expected ${expectedOffer.kind}, got ${terms.kind}`);
    }
    if (terms.orderId.toLowerCase() !== expectedOffer.orderId.toLowerCase()) {
      throw new Error("Order ID does not match checkout offer");
    }
    if (terms.holdAmount !== expectedOffer.holdAmount) {
      throw new Error(
        `Hold amount mismatch: expected ${expectedOffer.holdAmount}, got ${terms.holdAmount}`,
      );
    }
    if (terms.merchantPubkey.toLowerCase() !== expectedOffer.merchantPubkey.toLowerCase()) {
      throw new Error("Merchant pubkey does not match checkout offer");
    }
    if (terms.merchantAddress !== expectedOffer.merchantAddress) {
      throw new Error("Merchant payout address does not match checkout offer");
    }
    if (terms.releaseTime !== expectedOffer.releaseTime) {
      throw new Error("Release deadline does not match checkout offer");
    }
    if (expectedOffer.kind === "asset" && terms.assetId !== expectedOffer.assetId) {
      throw new Error("Asset ID does not match checkout offer");
    }
  }

  const contract = instantiateHoldContract(ark, terms);
  const exitSecurity = inspectTapTreeExitSecurity(
    contract,
    terms.customerPubkey,
    terms.merchantPubkey,
  );
  if (!exitSecurity.customerControlsAllExits || exitSecurity.merchantHasAnyUnilateralLeaf) {
    throw new Error(
      "Contract security check failed: unilateral exit is not exclusively keyed to customerPubkey",
    );
  }

  return {
    contract,
    address: contract.address,
    pkScriptHex: bytesToHex(contract.pkScript),
    exitSecurity,
  };
}

export interface RestoredHold {
  txid: string;
  vout: number;
  fundedSats: bigint;
  fundedAssetAmount?: bigint;
  terms: HoldTerms;
  derivation: VerifiedHoldDerivation;
}

/**
 * Restore a payment hold purely from public indexer data given its funding `txid`:
 * 1. Fetches the virtual transaction PSBT from the public indexer.
 * 2. Extracts and decodes the `HoldTermsPacket` (`0x50`) from the Arkade `Extension` OP_RETURN.
 * 3. Independently re-derives the `PaymentHold` / `AssetPaymentHold` contract script.
 * 4. Confirms that the transaction actually locked the required BTC or Arkade Asset at that exact script.
 */
export async function restoreHoldFromPublicChain(
  ark: Arkade,
  indexer: IndexerProvider,
  fundingTxid: string,
  expectedOffer?: CheckoutOffer,
): Promise<RestoredHold> {
  const { txs } = await indexer.getVirtualTxs([fundingTxid]);
  if (!txs.length || !txs[0]) {
    throw new Error(`Funding transaction ${fundingTxid} not found on indexer`);
  }
  const tx = Transaction.fromPSBT(base64ToBytes(txs[0]));
  const terms = HoldTermsPacket.fromTx(tx);
  if (!terms) {
    throw new Error(`Transaction ${fundingTxid} does not contain a HoldTermsPacket (0x50)`);
  }

  const derivation = verifyAndDeriveHold(ark, terms, expectedOffer);

  // Locate the output paying the derived hold contract script
  let matchedVout = -1;
  let fundedSats = 0n;
  for (let i = 0; i < tx.outputsLength; i++) {
    const out = tx.getOutput(i);
    if (out.script && equalBytes(out.script, derivation.contract.pkScript)) {
      matchedVout = i;
      fundedSats = out.amount ?? 0n;
      break;
    }
  }
  if (matchedVout < 0) {
    throw new Error(
      `Funding transaction ${fundingTxid} has no output matching derived hold script ${derivation.address}`,
    );
  }

  let fundedAssetAmount: bigint | undefined;
  if (terms.kind === "btc") {
    if (fundedSats < terms.holdAmount) {
      throw new Error(
        `BTC hold output is underfunded: expected ${terms.holdAmount} sats, found ${fundedSats} sats`,
      );
    }
  } else {
    if (fundedSats < terms.carrierSats) {
      throw new Error(
        `Asset hold output has insufficient carrier sats: expected ${terms.carrierSats}, found ${fundedSats}`,
      );
    }
    const ext = Extension.fromTx(tx);
    const assetPkt = ext.getAssetPacket();
    if (!assetPkt) {
      throw new Error(`Asset hold funding tx ${fundingTxid} is missing an AssetPacket`);
    }
    let totalForVout = 0n;
    for (const grp of assetPkt.groups) {
      const resolvedId = grp.assetId?.toString();
      if (resolvedId === terms.assetId) {
        for (const aOut of grp.outputs) {
          if (aOut.vout === matchedVout) {
            totalForVout += aOut.amount;
          }
        }
      }
    }
    if (totalForVout < terms.holdAmount) {
      throw new Error(
        `Asset hold output is underfunded: expected ${terms.holdAmount} units of ${terms.assetId}, found ${totalForVout}`,
      );
    }
    fundedAssetAmount = totalForVout;
  }

  return {
    txid: fundingTxid,
    vout: matchedVout,
    fundedSats,
    fundedAssetAmount,
    terms,
    derivation,
  };
}
