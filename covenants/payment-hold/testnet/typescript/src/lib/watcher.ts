import {
  ArkAddress,
  Extension,
  type IndexerProvider,
  scriptFromTapLeafScript,
  Transaction,
  type VirtualCoin,
} from "@arkade-os/sdk";
import {
  ASSET_HOLD_CARRIER_SATS,
  bytesToHex,
  equalBytes,
  type HoldContract,
} from "./contracts.ts";
import { base64ToBytes, type HoldTerms } from "./terms.ts";

export type HoldPhase =
  | "awaiting_funding"
  | "authorized"
  | "settling"
  | "captured"
  | "voided"
  | "reclaimed"
  | "exited";

export interface ClassifiedHoldSpend {
  fnName: "capture" | "voidHold" | "reclaim" | "unilateral";
  spendingTxid: string;
  checkpointTxid?: string;
  /** Captured amount paid to merchant (satoshis for BTC; base asset units for Asset holds). */
  capturedAmount: bigint;
  /** Remainder / refund returned to customer (satoshis for BTC; base asset units for Asset holds). */
  returnedAmount: bigint;
  /** Carrier satoshis received by merchant and customer (relevant for Asset holds). */
  merchantSats: bigint;
  customerSats: bigint;
}

export interface HoldStatusSnapshot {
  phase: HoldPhase;
  address: string;
  pkScriptHex: string;
  holdVtxo?: VirtualCoin;
  fundedSats: bigint;
  fundedAssetAmount: bigint;
  isExpired: boolean;
  secondsUntilExpiry: number;
  settlement?: ClassifiedHoldSpend;
}

/**
 * Classify a spending transaction of a `PaymentHold` or `AssetPaymentHold` contract by matching:
 * 1. The revealed `arkadeScript` in `arkTx`'s `EmulatorPacket` against `contract.vtxoScript.compiled`, OR
 * 2. The revealed Taproot script leaf in `checkpointTx` / L1 `unilateral` tx against `contract.vtxoScript.compiled`.
 *
 * Then extracts the exact merchant capture and customer remainder amounts directly from the
 * spending transaction's outputs (and `AssetPacket` for Arkade Asset holds).
 */
export function classifyHoldSpend(
  contract: HoldContract,
  terms: HoldTerms,
  spendingTx: Transaction,
  spendingTxid: string,
  checkpointTx?: Transaction,
  checkpointTxid?: string,
): ClassifiedHoldSpend {
  const compiled = contract.vtxoScript.compiled;
  const validFns = new Set(["capture", "voidHold", "reclaim", "unilateral"]);
  let matchedFn: "capture" | "voidHold" | "reclaim" | "unilateral" | null = null;

  // 1. Match revealed Arkade Script inside EmulatorPacket on the offchain arkTx
  try {
    const ext = Extension.fromTx(spendingTx);
    const emu = ext.getEmulatorPacket();
    if (emu) {
      for (const entry of emu.entries) {
        for (const fn of compiled) {
          if (validFns.has(fn.name) && fn.arkadeScript && equalBytes(entry.script, fn.arkadeScript)) {
            matchedFn = fn.name as "capture" | "voidHold" | "reclaim";
            break;
          }
        }
        if (matchedFn) break;
      }
    }
  } catch {
    // Non-extension or L1 transaction; fall through to tapleaf matching
  }

  // 2. Match revealed Tapscript leaf on checkpointTx (or L1 unilateral spend)
  if (!matchedFn) {
    for (const txToInspect of [checkpointTx, spendingTx]) {
      if (!txToInspect) continue;
      for (let i = 0; i < txToInspect.inputsLength; i++) {
        const inp = txToInspect.getInput(i);
        const leafScripts: Uint8Array[] = [];
        if (inp.tapLeafScript?.length) {
          for (const leaf of inp.tapLeafScript) {
            leafScripts.push(scriptFromTapLeafScript(leaf));
          }
        }
        if (inp.finalScriptWitness && inp.finalScriptWitness.length >= 2) {
          const maybeScript = inp.finalScriptWitness[inp.finalScriptWitness.length - 2];
          if (maybeScript) leafScripts.push(maybeScript);
        }
        for (const revealed of leafScripts) {
          for (const fn of compiled) {
            if (!validFns.has(fn.name)) continue;
            const compiledLeaf = scriptFromTapLeafScript(fn.tapLeafScript);
            if (equalBytes(revealed, compiledLeaf)) {
              matchedFn = fn.name as "capture" | "voidHold" | "reclaim" | "unilateral";
              break;
            }
          }
          if (matchedFn) break;
        }
        if (matchedFn) break;
      }
      if (matchedFn) break;
    }
  }

  if (!matchedFn) {
    throw new Error(`Unable to classify hold spend in transaction ${spendingTxid}`);
  }

  const mAddr = ArkAddress.decode(terms.merchantAddress);
  const cAddr = ArkAddress.decode(terms.customerAddress);

  let merchantSats = 0n;
  let customerSats = 0n;
  const merchantVouts = new Set<number>();
  const customerVouts = new Set<number>();

  for (let i = 0; i < spendingTx.outputsLength; i++) {
    const out = spendingTx.getOutput(i);
    if (!out.script) continue;
    const amt = out.amount ?? 0n;
    if (equalBytes(out.script, mAddr.pkScript) || equalBytes(out.script, mAddr.subdustPkScript)) {
      merchantSats += amt;
      merchantVouts.add(i);
    }
    if (equalBytes(out.script, cAddr.pkScript) || equalBytes(out.script, cAddr.subdustPkScript)) {
      customerSats += amt;
      customerVouts.add(i);
    }
  }

  if (terms.kind === "btc") {
    if (matchedFn === "capture") {
      // Handle self-payment edge case if merchantAddress === customerAddress in tests
      if (equalBytes(mAddr.pkScript, cAddr.pkScript)) {
        const out0 = spendingTx.getOutput(0)?.amount ?? 0n;
        const out1 = spendingTx.outputsLength > 1 ? (spendingTx.getOutput(1)?.amount ?? 0n) : 0n;
        // Out1 may be Extension OP_RETURN (0 sats), so check script
        const out1Script = spendingTx.outputsLength > 1 ? spendingTx.getOutput(1)?.script : undefined;
        const isCustomerOut1 =
          out1Script &&
          (equalBytes(out1Script, cAddr.pkScript) || equalBytes(out1Script, cAddr.subdustPkScript));
        return {
          fnName: matchedFn,
          spendingTxid,
          checkpointTxid,
          capturedAmount: out0,
          returnedAmount: isCustomerOut1 ? out1 : 0n,
          merchantSats: out0,
          customerSats: isCustomerOut1 ? out1 : 0n,
        };
      }
      return {
        fnName: matchedFn,
        spendingTxid,
        checkpointTxid,
        capturedAmount: merchantSats,
        returnedAmount: customerSats,
        merchantSats,
        customerSats,
      };
    }

    const returned = customerSats > 0n ? customerSats : (spendingTx.getOutput(0)?.amount ?? 0n);
    return {
      fnName: matchedFn,
      spendingTxid,
      checkpointTxid,
      capturedAmount: 0n,
      returnedAmount: returned,
      merchantSats: 0n,
      customerSats: returned,
    };
  }

  // Asset hold: inspect AssetPacket outputs
  let merchantAssets = 0n;
  let customerAssets = 0n;
  try {
    const ext = Extension.fromTx(spendingTx);
    const assetPkt = ext.getAssetPacket();
    if (assetPkt && terms.assetId) {
      for (const grp of assetPkt.groups) {
        if (grp.assetId?.toString() !== terms.assetId) continue;
        if (equalBytes(mAddr.pkScript, cAddr.pkScript)) {
          for (const out of grp.outputs) {
            if (out.vout === 0) {
              if (matchedFn === "capture") merchantAssets += out.amount;
              else customerAssets += out.amount;
            } else if (out.vout === 1) {
              customerAssets += out.amount;
            }
          }
        } else {
          for (const out of grp.outputs) {
            if (merchantVouts.has(out.vout)) merchantAssets += out.amount;
            if (customerVouts.has(out.vout)) customerAssets += out.amount;
          }
        }
      }
    }
  } catch {
    // Unilateral L1 exit carries no offchain AssetPacket
  }

  return {
    fnName: matchedFn,
    spendingTxid,
    checkpointTxid,
    capturedAmount: matchedFn === "capture" ? merchantAssets : 0n,
    returnedAmount: customerAssets,
    merchantSats,
    customerSats,
  };
}

function vtxoMeetsHoldTerms(vtxo: VirtualCoin, terms: HoldTerms): boolean {
  const sats = BigInt(vtxo.value);
  if (terms.kind === "btc") {
    return sats >= terms.holdAmount;
  }
  const requiredCarrier = terms.carrierSats || ASSET_HOLD_CARRIER_SATS;
  if (sats < requiredCarrier) return false;
  const assetAmt = (vtxo.assets ?? [])
    .filter((a) => a.assetId === terms.assetId)
    .reduce((sum, a) => sum + BigInt(a.amount), 0n);
  return assetAmt >= terms.holdAmount;
}

/**
 * Query the public Arkade indexer for the current lifecycle phase of a payment hold
 * without relying on any backend database.
 */
export async function fetchHoldStatus(
  indexer: IndexerProvider,
  contract: HoldContract,
  terms: HoldTerms,
  nowUnixSec = Math.floor(Date.now() / 1000),
): Promise<HoldStatusSnapshot> {
  const pkScriptHex = bytesToHex(contract.pkScript);
  const { vtxos } = await indexer.getVtxos({ scripts: [pkScriptHex] });
  const secondsUntilExpiry = Number(terms.releaseTime) - nowUnixSec;
  const isExpired = secondsUntilExpiry <= 0;

  // Exclude unrelated / underfunded outputs so dust or partial sends cannot spoof authorization
  // or hide a properly funded hold's settlement history.
  const qualifying = vtxos.filter((v) => vtxoMeetsHoldTerms(v, terms));
  if (qualifying.length === 0) {
    return {
      phase: "awaiting_funding",
      address: contract.address,
      pkScriptHex,
      fundedSats: 0n,
      fundedAssetAmount: 0n,
      isExpired,
      secondsUntilExpiry,
    };
  }

  // Prefer an unspent qualifying VTXO if multiple exist, otherwise inspect the most recent one
  const sorted = [...qualifying].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const activeVtxo = sorted.find((v) => !v.isSpent && !v.spentBy && !v.isUnrolled) ?? sorted[0]!;

  const fundedSats = BigInt(activeVtxo.value);
  const fundedAssetAmount =
    terms.kind === "asset" && terms.assetId
      ? (activeVtxo.assets ?? [])
          .filter((a) => a.assetId === terms.assetId)
          .reduce((sum, a) => sum + BigInt(a.amount), 0n)
      : 0n;

  if (activeVtxo.isUnrolled) {
    return {
      phase: "exited",
      address: contract.address,
      pkScriptHex,
      holdVtxo: activeVtxo,
      fundedSats,
      fundedAssetAmount,
      isExpired,
      secondsUntilExpiry,
    };
  }

  const arkTxId = activeVtxo.arkTxId || undefined;
  const checkpointTxId = activeVtxo.spentBy || undefined;

  if (!activeVtxo.isSpent && !arkTxId && !checkpointTxId) {
    return {
      phase: "authorized",
      address: contract.address,
      pkScriptHex,
      holdVtxo: activeVtxo,
      fundedSats,
      fundedAssetAmount,
      isExpired,
      secondsUntilExpiry,
    };
  }

  // Fetch spending arkTx and checkpointTx separately (getVirtualTxs does not preserve input order)
  const [arkRes, cpRes] = await Promise.all([
    arkTxId ? indexer.getVirtualTxs([arkTxId]) : Promise.resolve({ txs: [] as string[] }),
    checkpointTxId
      ? indexer.getVirtualTxs([checkpointTxId])
      : Promise.resolve({ txs: [] as string[] }),
  ]);
  const spendingPsbt = arkRes.txs[0] ?? cpRes.txs[0];
  const spendingTx = spendingPsbt ? Transaction.fromPSBT(base64ToBytes(spendingPsbt)) : undefined;
  const checkpointTx = cpRes.txs[0]
    ? Transaction.fromPSBT(base64ToBytes(cpRes.txs[0]))
    : undefined;

  if (!spendingTx) {
    return {
      phase: "settling",
      address: contract.address,
      pkScriptHex,
      holdVtxo: activeVtxo,
      fundedSats,
      fundedAssetAmount,
      isExpired,
      secondsUntilExpiry,
    };
  }

  const settlement = classifyHoldSpend(
    contract,
    terms,
    spendingTx,
    arkTxId ?? checkpointTxId!,
    checkpointTx,
    checkpointTxId,
  );

  const phaseMap: Record<ClassifiedHoldSpend["fnName"], HoldPhase> = {
    capture: "captured",
    voidHold: "voided",
    reclaim: "reclaimed",
    unilateral: "exited",
  };

  return {
    phase: phaseMap[settlement.fnName],
    address: contract.address,
    pkScriptHex,
    holdVtxo: activeVtxo,
    fundedSats,
    fundedAssetAmount,
    isExpired,
    secondsUntilExpiry,
    settlement,
  };
}

/**
 * Subscribe to live hold status changes via the Arkade indexer SSE stream (with polling fallback
 * so UI timers and deadline transitions update smoothly). Returns an unsubscribe callback.
 */
export function watchHoldStatus(params: {
  indexer: IndexerProvider;
  contract: HoldContract;
  terms: HoldTerms;
  onUpdate: (snapshot: HoldStatusSnapshot) => void;
  onError?: (err: unknown) => void;
  pollIntervalMs?: number;
}): () => void {
  const { indexer, contract, terms, onUpdate, onError, pollIntervalMs = 4000 } = params;
  const pkScriptHex = bytesToHex(contract.pkScript);
  const abortController = new AbortController();
  let stopped = false;
  let subscriptionId: string | undefined;
  let latestGeneration = 0;

  const refresh = async () => {
    if (stopped) return;
    const myGeneration = ++latestGeneration;
    try {
      const snap = await fetchHoldStatus(indexer, contract, terms);
      if (!stopped && myGeneration === latestGeneration) {
        onUpdate(snap);
      }
    } catch (err) {
      if (!stopped && myGeneration === latestGeneration) {
        onError?.(err);
      }
    }
  };

  void refresh();

  const timer = setInterval(() => {
    void refresh();
  }, pollIntervalMs);

  void (async () => {
    try {
      subscriptionId = await indexer.subscribeForScripts(
        [pkScriptHex],
        undefined,
        abortController.signal,
      );
      for await (const _update of indexer.getSubscription(subscriptionId, abortController.signal)) {
        if (stopped) break;
        await refresh();
      }
    } catch (err) {
      if (!stopped && !(err instanceof Error && err.name === "AbortError")) {
        onError?.(err);
      }
    }
  })();

  return () => {
    stopped = true;
    clearInterval(timer);
    abortController.abort();
    if (subscriptionId) {
      void indexer.unsubscribeForScripts(subscriptionId, [pkScriptHex]).catch(() => {});
    }
  };
}
