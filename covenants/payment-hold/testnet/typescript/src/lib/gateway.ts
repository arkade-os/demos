import {
  ArkAddress,
  Arkade,
  ArkadeContractHandler,
  canSpendOffchain,
  type Identity,
  type IndexerProvider,
  OnchainWallet,
  type OperatorProvider,
  Transaction,
  UnilateralExit,
  type VirtualCoin,
  type Wallet,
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
} from "./contracts.ts";
import {
  base64ToBytes,
  bytesToBase64,
  HoldTermsPacket,
  type HoldTerms,
  verifyAndDeriveHold,
} from "./terms.ts";

export interface AuthorizeHoldResult {
  txid: string;
  address: string;
  contract: HoldContract;
}

/**
 * Customer authorizes a Bitcoin or Arkade Asset hold:
 * 1. Independently verifies `terms` and derives the Taproot hold contract.
 * 2. Verifies that the unilateral CSV exit path is exclusively controlled by `customerPubkey`.
 * 3. Sends the hold funds (and `HoldTermsPacket` TLV `0x50` + `tapTree`) in one atomic VTXO.
 */
export async function authorizeHold(
  customerWallet: Wallet,
  customerArk: Arkade,
  terms: HoldTerms,
): Promise<AuthorizeHoldResult> {
  const { contract, address } = verifyAndDeriveHold(customerArk, terms);
  const packet = new HoldTermsPacket(terms);

  const txid = await customerWallet.send({
    address,
    amount: Number(terms.kind === "btc" ? terms.holdAmount : terms.carrierSats),
    assets:
      terms.kind === "asset" && terms.assetId
        ? [{ assetId: terms.assetId, amount: terms.holdAmount }]
        : undefined,
    extensions: [{ type: packet.type(), payload: packet.serialize() }],
    tapTree: contract.tapTree,
  });

  return { txid, address, contract };
}

export interface FindHoldCoinOptions {
  maxAttempts?: number;
  delayMs?: number;
  /**
   * When true (used by `voidHold` and `reclaimHold`), prefers an output meeting `terms.carrierSats`
   * first, then falls back to `>= DUST_SATS` so an underfunded asset coin can still be refunded.
   * Defaults to false so `captureHold` never picks an underfunded coin that lacks carrier sats
   * for a partial capture's customer remainder output.
   */
  allowMinimalCarrierFallback?: boolean;
}

/** Resolve the spendable hold VTXO sitting at `contract`, retrying briefly if indexer is catching up. */
export async function findSpendableHoldCoin(
  contract: HoldContract,
  terms: HoldTerms,
  options?: FindHoldCoinOptions,
): Promise<VirtualCoin> {
  const maxAttempts = options?.maxAttempts ?? 8;
  const delayMs = options?.delayMs ?? 400;
  const allowMinimalCarrierFallback = options?.allowMinimalCarrierFallback ?? false;
  const requiredCarrier = terms.carrierSats || ASSET_HOLD_CARRIER_SATS;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const utxos = await contract.getUtxos();
    const now = { timestamp: new Date() };
    const spendable = utxos.filter((coin) => canSpendOffchain(coin, now));

    if (terms.kind === "btc") {
      const match = spendable.find((coin) => BigInt(coin.value) >= terms.holdAmount);
      if (match) return match;
    } else {
      const assetAmtOf = (coin: VirtualCoin) =>
        (coin.assets ?? [])
          .filter((a) => a.assetId === terms.assetId)
          .reduce((s, a) => s + BigInt(a.amount), 0n);

      const fullMatch = spendable.find(
        (coin) =>
          assetAmtOf(coin) >= terms.holdAmount && BigInt(coin.value) >= requiredCarrier,
      );
      if (fullMatch) return fullMatch;

      if (allowMinimalCarrierFallback) {
        const minimalMatch = spendable.find(
          (coin) => assetAmtOf(coin) >= terms.holdAmount && BigInt(coin.value) >= DUST_SATS,
        );
        if (minimalMatch) return minimalMatch;
      }
    }

    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`No spendable hold VTXO found at ${contract.address}`);
}

export interface SettleHoldResult {
  txid: string;
  capturedAmount: bigint;
  returnedAmount: bigint;
}

/**
 * Merchant captures `captureAmount` (<= `holdAmount`) from an authorized hold.
 * Any uncaptured remainder automatically returns to `terms.customerAddress` in the SAME transaction.
 */
export async function captureHold(
  merchantArk: Arkade,
  terms: HoldTerms,
  captureAmount: bigint,
  explicitCoin?: VirtualCoin,
): Promise<SettleHoldResult> {
  const { contract } = verifyAndDeriveHold(merchantArk, terms);
  const coin = explicitCoin ?? (await findSpendableHoldCoin(contract, terms));
  const merchantAddr = ArkAddress.decode(terms.merchantAddress);
  const customerAddr = ArkAddress.decode(terms.customerAddress);

  if (terms.kind === "btc") {
    const held = BigInt(coin.value);
    if (captureAmount < DUST_SATS) {
      throw new Error(`BTC captureAmount (${captureAmount}) must be at least ${DUST_SATS} sats`);
    }
    if (captureAmount > held) {
      throw new Error(`BTC captureAmount (${captureAmount}) exceeds held ${held} sats`);
    }
    const remainder = held - captureAmount;
    const outputs =
      remainder >= DUST_SATS
        ? [
            { script: merchantAddr.pkScript, amount: captureAmount },
            { script: customerAddr.pkScript, amount: remainder },
          ]
        : remainder > 0n
          ? [
              { script: merchantAddr.pkScript, amount: captureAmount },
              { script: customerAddr.subdustPkScript, amount: remainder },
            ]
          : [{ script: merchantAddr.pkScript, amount: captureAmount }];

    const { txid } = await contract.functions
      .capture({ arkadeScript: [captureAmount] })
      .from(coin)
      .to(outputs)
      .send();

    return { txid, capturedAmount: captureAmount, returnedAmount: remainder };
  }

  // Arkade Asset hold capture
  const assetId = terms.assetId!;
  const heldAssets = (coin.assets ?? [])
    .filter((a) => a.assetId === assetId)
    .reduce((s, a) => s + BigInt(a.amount), 0n);
  if (captureAmount <= 0n || captureAmount > heldAssets) {
    throw new Error(`Asset captureAmount (${captureAmount}) must be in 1..${heldAssets}`);
  }
  const remainderAssets = heldAssets - captureAmount;
  const heldSats = BigInt(coin.value);
  const remainderSats = heldSats - DUST_SATS;

  const outputs =
    remainderAssets > 0n || remainderSats >= DUST_SATS
      ? [
          { script: merchantAddr.pkScript, amount: DUST_SATS },
          { script: customerAddr.pkScript, amount: remainderSats },
        ]
      : remainderSats > 0n
        ? [
            { script: merchantAddr.pkScript, amount: DUST_SATS },
            { script: customerAddr.subdustPkScript, amount: remainderSats },
          ]
        : [{ script: merchantAddr.pkScript, amount: DUST_SATS }];

  const assetOutputs =
    remainderAssets > 0n
      ? [
          { vout: 0, amount: captureAmount },
          { vout: 1, amount: remainderAssets },
        ]
      : [{ vout: 0, amount: captureAmount }];

  const { txid } = await contract.functions
    .capture({ arkadeScript: [captureAmount] })
    .from(coin)
    .withAsset({
      assetId,
      inputs: [{ vin: 0, amount: heldAssets }],
      outputs: assetOutputs,
    })
    .to(outputs)
    .send();

  return { txid, capturedAmount: captureAmount, returnedAmount: remainderAssets };
}

/** Merchant voids an authorized hold, returning 100% of held funds/assets to the customer. */
export async function voidHold(
  merchantArk: Arkade,
  terms: HoldTerms,
  explicitCoin?: VirtualCoin,
): Promise<SettleHoldResult> {
  const { contract } = verifyAndDeriveHold(merchantArk, terms);
  const coin =
    explicitCoin ??
    (await findSpendableHoldCoin(contract, terms, { allowMinimalCarrierFallback: true }));
  const customerAddr = ArkAddress.decode(terms.customerAddress);
  const heldSats = BigInt(coin.value);

  if (terms.kind === "btc") {
    const { txid } = await contract.functions
      .voidHold()
      .from(coin)
      .to(customerAddr.pkScript, heldSats)
      .send();
    return { txid, capturedAmount: 0n, returnedAmount: heldSats };
  }

  const assetId = terms.assetId!;
  const heldAssets = (coin.assets ?? [])
    .filter((a) => a.assetId === assetId)
    .reduce((s, a) => s + BigInt(a.amount), 0n);

  const { txid } = await contract.functions
    .voidHold()
    .from(coin)
    .withAsset({
      assetId,
      inputs: [{ vin: 0, amount: heldAssets }],
      outputs: [{ vout: 0, amount: heldAssets }],
    })
    .to(customerAddr.pkScript, heldSats)
    .send();

  return { txid, capturedAmount: 0n, returnedAmount: heldAssets };
}

/** Customer reclaims an expired hold after `terms.releaseTime` without merchant involvement. */
export async function reclaimHold(
  customerArk: Arkade,
  terms: HoldTerms,
  explicitCoin?: VirtualCoin,
): Promise<SettleHoldResult> {
  const { contract } = verifyAndDeriveHold(customerArk, terms);
  const coin =
    explicitCoin ??
    (await findSpendableHoldCoin(contract, terms, { allowMinimalCarrierFallback: true }));
  const customerAddr = ArkAddress.decode(terms.customerAddress);
  const heldSats = BigInt(coin.value);

  if (terms.kind === "btc") {
    const { txid } = await contract.functions
      .reclaim()
      .from(coin)
      .to(customerAddr.pkScript, heldSats)
      .send();
    return { txid, capturedAmount: 0n, returnedAmount: heldSats };
  }

  const assetId = terms.assetId!;
  const heldAssets = (coin.assets ?? [])
    .filter((a) => a.assetId === assetId)
    .reduce((s, a) => s + BigInt(a.amount), 0n);

  const { txid } = await contract.functions
    .reclaim()
    .from(coin)
    .withAsset({
      assetId,
      inputs: [{ vin: 0, amount: heldAssets }],
      outputs: [{ vout: 0, amount: heldAssets }],
    })
    .to(customerAddr.pkScript, heldSats)
    .send();

  return { txid, capturedAmount: 0n, returnedAmount: heldAssets };
}

export interface UnilateralExitVerification {
  customerExitPaths: string[];
  merchantExitPaths: string[];
  customerEstimate?: { totalFeeSats: number; fundingRequiredSats: number; txCount: number };
  customerSignedL1TxVsize: number;
  customerSignedL1Sequence: number;
  merchantUnilateralSignError: string;
  merchantCaptureOnchainError: string;
  csvTimelock: { type: "blocks" | "seconds"; value: bigint } | null;
}

/**
 * Verify end-to-end that if the operator is unavailable:
 * 1. The customer possesses a valid CSV unilateral exit path (`arkade:unilateral`) and can
 *    both estimate a full VTXO-tree unroll (`UnilateralExit.estimate`) and sign + finalize
 *    the Bitcoin L1 recovery spend (`buildOnchain()`).
 * 2. The merchant has ZERO operator-independent spending paths (`merchantExitPaths = []`),
 *    cannot finalize the customer's `unilateral` leaf on L1, and cannot finalize `capture`
 *    on L1 without the operator's tweaked cosignature.
 */
export async function verifyUnilateralExitGuarantees(params: {
  customerWallet: Wallet;
  merchantWallet: Wallet;
  customerArk: Arkade;
  merchantArk: Arkade;
  customerIdentity: Identity;
  merchantIdentity: Identity;
  indexer: IndexerProvider;
  terms: HoldTerms;
  holdCoin: VirtualCoin;
}): Promise<UnilateralExitVerification> {
  const {
    customerWallet,
    merchantWallet,
    customerArk,
    merchantArk,
    customerIdentity,
    merchantIdentity,
    indexer,
    terms,
    holdCoin,
  } = params;

  const customerContract = instantiateHoldContract(customerArk, terms);
  const merchantContract = instantiateHoldContract(merchantArk, terms);

  const treeSecurity = inspectTapTreeExitSecurity(
    customerContract,
    terms.customerPubkey,
    terms.merchantPubkey,
  );
  if (!treeSecurity.customerControlsAllExits || treeSecurity.merchantHasAnyUnilateralLeaf) {
    throw new Error("TapTree exit security check failed");
  }

  // Register the hold contract on both wallets' contract managers and inspect unilateral paths
  const customerManager = await customerWallet.getContractManager();
  const merchantManager = await merchantWallet.getContractManager();

  const customerStored = await customerManager.createContract({
    ...customerContract.toContractParams(),
    label: `hold-${terms.orderId.slice(0, 8)}`,
  });
  const merchantStored = await merchantManager.createContract({
    ...merchantContract.toContractParams(),
    label: `hold-${terms.orderId.slice(0, 8)}`,
  });

  const customerScript = ArkadeContractHandler.createScript(customerStored.params);
  const merchantScript = ArkadeContractHandler.createScript(merchantStored.params);

  const customerPubHex = bytesToHex(await customerIdentity.xOnlyPublicKey());
  const merchantPubHex = bytesToHex(await merchantIdentity.xOnlyPublicKey());

  const nameForLeaf = (leaf: [unknown, Uint8Array]) => {
    const found = customerContract.vtxoScript.compiled.find((fn) =>
      equalBytes(fn.tapLeafScript[1], leaf[1]),
    );
    return found ? `arkade:${found.name}` : "unknown";
  };

  const customerExitPaths = ArkadeContractHandler.getAllSpendingPaths(
    customerScript,
    customerStored,
    {
      collaborative: false,
      currentTime: Date.now(),
      walletDescriptor: `tr(${customerPubHex})`,
    },
  ).map((p) => nameForLeaf(p.leaf));

  const merchantExitPaths = ArkadeContractHandler.getAllSpendingPaths(
    merchantScript,
    merchantStored,
    {
      collaborative: false,
      currentTime: Date.now(),
      walletDescriptor: `tr(${merchantPubHex})`,
    },
  ).map((p) => nameForLeaf(p.leaf));

  if (customerExitPaths.length !== 1 || customerExitPaths[0] !== "arkade:unilateral") {
    throw new Error(
      `Expected customer to have ["arkade:unilateral"], got ${JSON.stringify(customerExitPaths)}`,
    );
  }
  if (merchantExitPaths.length !== 0) {
    throw new Error(
      `Expected merchant to have zero unilateral exit paths, got ${JSON.stringify(merchantExitPaths)}`,
    );
  }

  // Quote full tree unroll + exit package via UnilateralExit.estimate (graph mode requires 0 L1 balance)
  const outpoint = { txid: holdCoin.txid, vout: holdCoin.vout };
  const customerOnchain = await OnchainWallet.create(customerIdentity, "mutinynet");

  const customerEstimate = await UnilateralExit.estimate({
    wallet: customerWallet,
    onchainWallet: customerOnchain,
    sweepAddress: customerOnchain.address,
    vtxos: [outpoint],
    mode: "graph",
    networkName: "mutinynet",
  });

  // Build and sign the L1 unilateral recovery spend as customer vs merchant
  const customerDestScript = ArkAddress.decode(terms.customerAddress).pkScript;
  const merchantDestScript = ArkAddress.decode(terms.merchantAddress).pkScript;
  const heldSats = BigInt(holdCoin.value);
  const feeSats = heldSats > 500n ? heldSats - DUST_SATS : 0n;
  const payoutSats = heldSats - feeSats;

  const unsignedL1 = await customerContract.functions
    .unilateral()
    .from(holdCoin)
    .to(customerDestScript, payoutSats)
    .onchainFee(feeSats)
    .buildOnchain();

  const signedByCustomer = await customerIdentity.sign(unsignedL1.clone(), [0]);
  signedByCustomer.finalizeIdx(0);
  const customerSignedL1TxVsize = signedByCustomer.vsize;
  const customerSignedL1Sequence = signedByCustomer.getInput(0).sequence ?? 0;

  let merchantUnilateralSignError = "";
  let merchantUnexpectedlyFinalizedUnilateral = false;
  let unilateralCaught: unknown;
  try {
    const merchantAttempt = await merchantIdentity.sign(unsignedL1.clone(), [0]);
    merchantAttempt.finalizeIdx(0);
    merchantUnexpectedlyFinalizedUnilateral = true;
  } catch (err) {
    unilateralCaught = err;
    merchantUnilateralSignError = err instanceof Error ? err.message : String(err);
  }
  if (merchantUnexpectedlyFinalizedUnilateral) {
    throw new Error("Merchant unexpectedly finalized customer-only CSV leaf on L1");
  }
  if (!isExpectedL1FinalizationRefusal(merchantUnilateralSignError)) {
    throw new Error(
      `Merchant L1 unilateral check failed for unexpected non-signature reason: ${merchantUnilateralSignError}`,
      { cause: unilateralCaught },
    );
  }

  // Simulate the hold VTXO already unrolled onto Bitcoin L1 (providing the virtual tx bytes
  // as the L1 prevout so buildOnchain() does not fail with "missing prevout tx") and prove
  // that merchantIdentity alone CANNOT finalize `capture` without the operator's tweaked key.
  let merchantCaptureOnchainError = "";
  let merchantUnexpectedlyFinalizedCapture = false;
  let captureCaught: unknown;
  const simulatedUnrolledArk = await Arkade.connect({
    arkade: merchantArk.arkProvider,
    indexer,
    identity: merchantIdentity,
    onchain: {
      broadcastTransaction: async () => {
        throw new Error("dry-run only");
      },
      getRawTransaction: async (txid: string) => {
        const { txs } = await indexer.getVirtualTxs([txid]);
        if (!txs[0]) throw new Error(`Missing virtual tx ${txid}`);
        return Transaction.fromPSBT(base64ToBytes(txs[0])).toBytes();
      },
    },
  });
  try {
    const unrolledMerchantContract = instantiateHoldContract(simulatedUnrolledArk, terms);
    const unsignedMerchantCaptureL1 = await unrolledMerchantContract.functions
      .capture({ arkadeScript: [heldSats] })
      .from(holdCoin)
      .to(merchantDestScript, payoutSats)
      .onchainFee(feeSats)
      .buildOnchain();
    const merchantSignedCapture = await merchantIdentity.sign(unsignedMerchantCaptureL1, [0]);
    merchantSignedCapture.finalizeIdx(0);
    merchantUnexpectedlyFinalizedCapture = true;
  } catch (err) {
    captureCaught = err;
    merchantCaptureOnchainError = err instanceof Error ? err.message : String(err);
  } finally {
    await simulatedUnrolledArk.dispose();
  }
  if (merchantUnexpectedlyFinalizedCapture) {
    throw new Error("Merchant unexpectedly finalized capture leaf on L1 without operator");
  }
  if (!isExpectedL1FinalizationRefusal(merchantCaptureOnchainError)) {
    throw new Error(
      `Merchant L1 capture check failed for unexpected non-signature reason: ${merchantCaptureOnchainError}`,
      { cause: captureCaught },
    );
  }

  return {
    customerExitPaths,
    merchantExitPaths,
    customerEstimate: {
      totalFeeSats: customerEstimate.totals.totalFeeSats,
      fundingRequiredSats: customerEstimate.totals.fundingRequiredSats,
      txCount: customerEstimate.totals.txCount,
    },
    customerSignedL1TxVsize,
    customerSignedL1Sequence,
    merchantUnilateralSignError,
    merchantCaptureOnchainError,
    csvTimelock: treeSecurity.csvTimelock,
  };
}

/**
 * Craft and submit tampered / forbidden spends directly to the operator so callers (both the
 * automated verification suite and the interactive web Gateway Tamper Lab) can verify that
 * every invalid spend is refused by the contract / operator for the exact expected reason.
 */
export const ForbiddenSpends = {
  /** Customer tries to reclaim the hold BEFORE `terms.releaseTime`. */
  async earlyReclaim(
    customerArk: Arkade,
    terms: HoldTerms,
    coin: VirtualCoin,
  ): Promise<{ txid: string }> {
    return reclaimHold(customerArk, terms, coin);
  },

  /**
   * Stranger / customer tries to execute `capture` without the merchant's Schnorr signature,
   * submitting the raw PSBT + checkpoint directly to `operatorProvider.submitTx` to verify
   * server-side signature enforcement (not just client-side builder checks).
   */
  async unauthorizedCaptureToOperator(
    attackerArk: Arkade,
    attackerIdentity: Identity,
    operatorProvider: OperatorProvider,
    terms: HoldTerms,
    coin: VirtualCoin,
  ): Promise<unknown> {
    const contract = instantiateHoldContract(attackerArk, terms);
    const merchantAddr = ArkAddress.decode(terms.merchantAddress);
    const customerAddr = ArkAddress.decode(terms.customerAddress);
    const heldSats = BigInt(coin.value);

    // Construct outputs that satisfy EVERY covenant equation so the ONLY reason arkd
    // refuses the transaction is the forged / unauthorized merchant Schnorr signature.
    const builder =
      terms.kind === "btc"
        ? contract.functions
            .capture({ arkadeScript: [heldSats] })
            .from(coin)
            .to(merchantAddr.pkScript, heldSats)
        : contract.functions
            .capture({ arkadeScript: [terms.holdAmount] })
            .from(coin)
            .withAsset({
              assetId: terms.assetId!,
              inputs: [{ vin: 0, amount: terms.holdAmount }],
              outputs: [{ vout: 0, amount: terms.holdAmount }],
            })
            .to(
              heldSats > DUST_SATS
                ? [
                    { script: merchantAddr.pkScript, amount: DUST_SATS },
                    { script: customerAddr.pkScript, amount: heldSats - DUST_SATS },
                  ]
                : [{ script: merchantAddr.pkScript, amount: heldSats }],
            );

    const { arkTx, checkpoints } = await builder.build();
    // Forge a 64-byte Schnorr signature with attackerIdentity claiming to be merchantPubkey
    // so arkd runs server-side BIP-340 Tapscript signature verification and rejects it.
    const input0 = arkTx.getInput(0);
    const leafScriptWithVer = input0.tapLeafScript?.[0]?.[1];
    if (leafScriptWithVer && input0.witnessUtxo) {
      const script = leafScriptWithVer.subarray(0, -1);
      const leafVer = leafScriptWithVer[leafScriptWithVer.length - 1]!;
      const leafHash = await bip341TapLeafHash(script, leafVer);
      const prevoutScripts = Array.from({ length: arkTx.inputsLength }, (_, i) => {
        const w = arkTx.getInput(i).witnessUtxo;
        if (!w) throw new Error(`Missing witnessUtxo on input ${i}`);
        return w.script;
      });
      const prevoutAmounts = Array.from(
        { length: arkTx.inputsLength },
        (_, i) => arkTx.getInput(i).witnessUtxo!.amount,
      );
      // preimageWitnessV1 is exposed on @scure/btc-signer Transaction instances
      const preimage = (
        arkTx as unknown as {
          preimageWitnessV1(
            idx: number,
            scripts: Uint8Array[],
            sighashType: number,
            amounts: bigint[],
            codeSep?: number,
            leafScript?: Uint8Array,
            leafVer?: number,
          ): Uint8Array;
        }
      ).preimageWitnessV1(0, prevoutScripts, 0x00, prevoutAmounts, undefined, script, leafVer);
      const forgedSig = await attackerIdentity.signMessage(preimage, "schnorr");
      arkTx.updateInput(
        0,
        {
          tapScriptSig: [[{ pubKey: hexToBytes(terms.merchantPubkey), leafHash }, forgedSig]],
        },
        true,
      );
    }
    return operatorProvider.submitTx(
      bytesToBase64(arkTx.toPSBT()),
      checkpoints.map((c) => bytesToBase64(c.toPSBT())),
    );
  },

  /**
   * Merchant witnesses `witnessedCapture`, but inflates output 0 to take `actualTaken > witnessedCapture`
   * (or witnesses `captureAmount > held`). Inputs & outputs remain balanced so ONLY the covenant stops it.
   */
  async overCaptureOutputInflation(
    merchantArk: Arkade,
    terms: HoldTerms,
    coin: VirtualCoin,
    witnessedCapture: bigint,
    actualTaken: bigint,
  ): Promise<{ txid: string }> {
    const contract = instantiateHoldContract(merchantArk, terms);
    const merchantAddr = ArkAddress.decode(terms.merchantAddress);
    const customerAddr = ArkAddress.decode(terms.customerAddress);
    const heldSats = BigInt(coin.value);

    if (terms.kind === "btc") {
      if (actualTaken <= 0n || actualTaken > heldSats) {
        throw new Error(
          `overCaptureOutputInflation: actualTaken (${actualTaken}) must be within 1..${heldSats}`,
        );
      }
      if (actualTaken <= witnessedCapture && witnessedCapture <= heldSats) {
        throw new Error(
          `overCaptureOutputInflation: probe (${witnessedCapture} witnessed vs ${actualTaken} actual on ${heldSats} held) would be a valid capture instead of an over-capture`,
        );
      }
      const leftover = heldSats - actualTaken;
      const outputs =
        leftover >= DUST_SATS
          ? [
              { script: merchantAddr.pkScript, amount: actualTaken },
              { script: customerAddr.pkScript, amount: leftover },
            ]
          : leftover > 0n
            ? [
                { script: merchantAddr.pkScript, amount: actualTaken },
                { script: customerAddr.subdustPkScript, amount: leftover },
              ]
            : [{ script: merchantAddr.pkScript, amount: actualTaken }];

      return contract.functions
        .capture({ arkadeScript: [witnessedCapture] })
        .from(coin)
        .to(outputs)
        .send();
    }

    const assetId = terms.assetId!;
    const heldAssets = (coin.assets ?? [])
      .filter((a) => a.assetId === assetId)
      .reduce((s, a) => s + BigInt(a.amount), 0n);
    if (actualTaken <= 0n || actualTaken > heldAssets) {
      throw new Error(
        `overCaptureOutputInflation: actualTaken (${actualTaken}) must be within 1..${heldAssets}`,
      );
    }
    if (actualTaken <= witnessedCapture && witnessedCapture <= heldAssets) {
      throw new Error(
        `overCaptureOutputInflation: probe (${witnessedCapture} witnessed vs ${actualTaken} actual on ${heldAssets} held) would be a valid capture instead of an over-capture`,
      );
    }
    const leftoverAssets = heldAssets - actualTaken;

    return contract.functions
      .capture({ arkadeScript: [witnessedCapture] })
      .from(coin)
      .withAsset({
        assetId,
        inputs: [{ vin: 0, amount: heldAssets }],
        outputs:
          leftoverAssets > 0n
            ? [
                { vout: 0, amount: actualTaken },
                { vout: 1, amount: leftoverAssets },
              ]
            : [{ vout: 0, amount: actualTaken }],
      })
      .to(
        leftoverAssets > 0n || heldSats - DUST_SATS >= DUST_SATS
          ? [
              { script: merchantAddr.pkScript, amount: DUST_SATS },
              { script: customerAddr.pkScript, amount: heldSats - DUST_SATS },
            ]
          : [{ script: merchantAddr.pkScript, amount: heldSats }],
      )
      .send();
  },

  /**
   * Merchant captures a partial amount `captureAmount < held`, but redirects the customer's
   * remainder (output 1) to `merchantAddress` instead of `customerAddress`.
   */
  async redirectRemainderToMerchant(
    merchantArk: Arkade,
    terms: HoldTerms,
    coin: VirtualCoin,
    captureAmount: bigint,
  ): Promise<{ txid: string }> {
    const contract = instantiateHoldContract(merchantArk, terms);
    const merchantAddr = ArkAddress.decode(terms.merchantAddress);
    const heldSats = BigInt(coin.value);

    if (terms.kind === "btc") {
      const remainder = heldSats - captureAmount;
      if (remainder <= 0n) {
        throw new Error(
          `redirectRemainderToMerchant requires a partial capture with positive remainder (held=${heldSats}, capture=${captureAmount})`,
        );
      }
      return contract.functions
        .capture({ arkadeScript: [captureAmount] })
        .from(coin)
        .to([
          { script: merchantAddr.pkScript, amount: captureAmount },
          {
            script: remainder >= DUST_SATS ? merchantAddr.pkScript : merchantAddr.subdustPkScript,
            amount: remainder,
          },
        ])
        .send();
    }

    const assetId = terms.assetId!;
    const heldAssets = (coin.assets ?? [])
      .filter((a) => a.assetId === assetId)
      .reduce((s, a) => s + BigInt(a.amount), 0n);
    const remainderAssets = heldAssets - captureAmount;
    if (remainderAssets <= 0n) {
      throw new Error(
        `redirectRemainderToMerchant requires a partial capture with positive remainder (held=${heldAssets}, capture=${captureAmount})`,
      );
    }

    return contract.functions
      .capture({ arkadeScript: [captureAmount] })
      .from(coin)
      .withAsset({
        assetId,
        inputs: [{ vin: 0, amount: heldAssets }],
        outputs: [
          { vout: 0, amount: captureAmount },
          { vout: 1, amount: remainderAssets },
        ],
      })
      .to([
        { script: merchantAddr.pkScript, amount: DUST_SATS },
        { script: merchantAddr.pkScript, amount: heldSats - DUST_SATS },
      ])
      .send();
  },

  /** Merchant calls `voidHold()` but sends the voided funds/assets to `merchantAddress`. */
  async redirectVoidToMerchant(
    merchantArk: Arkade,
    terms: HoldTerms,
    coin: VirtualCoin,
  ): Promise<{ txid: string }> {
    const contract = instantiateHoldContract(merchantArk, terms);
    const merchantAddr = ArkAddress.decode(terms.merchantAddress);
    const heldSats = BigInt(coin.value);

    if (terms.kind === "btc") {
      return contract.functions
        .voidHold()
        .from(coin)
        .to(merchantAddr.pkScript, heldSats)
        .send();
    }

    const assetId = terms.assetId!;
    const heldAssets = (coin.assets ?? [])
      .filter((a) => a.assetId === assetId)
      .reduce((s, a) => s + BigInt(a.amount), 0n);

    return contract.functions
      .voidHold()
      .from(coin)
      .withAsset({
        assetId,
        inputs: [{ vin: 0, amount: heldAssets }],
        outputs: [{ vout: 0, amount: heldAssets }],
      })
      .to(merchantAddr.pkScript, heldSats)
      .send();
  },
};

export function isExpectedL1FinalizationRefusal(message: string): boolean {
  const lower = message.toLowerCase();
  if (
    lower.includes("missing prevout") ||
    lower.includes("prevtxunavailableerror") ||
    lower.includes("missing virtual tx") ||
    lower.includes("nosuchmempool") ||
    lower.includes("fetch failed") ||
    lower.includes("econnrefused") ||
    lower.includes("timeout")
  ) {
    return false;
  }
  return (
    lower.includes("no taproot scripts signed") ||
    lower.includes("finalize/taproot") ||
    lower.includes("unable to finalize") ||
    lower.includes("missing signature") ||
    lower.includes("missing tapscript spend sig") ||
    lower.includes("external leaf signatures are required")
  );
}

export function formatHoldAmount(
  amount: bigint,
  terms: Pick<HoldTerms, "kind" | "assetTicker" | "assetDecimals" | "assetId">,
): string {
  if (terms.kind === "btc") {
    return `${amount.toLocaleString("en-US")} sats`;
  }
  const decimals = terms.assetDecimals ?? 0;
  const ticker = terms.assetTicker || (terms.assetId ? `${terms.assetId.slice(0, 8)}…` : "ASSET");
  if (decimals <= 0) {
    return `${amount.toLocaleString("en-US")} ${ticker}`;
  }
  const factor = 10n ** BigInt(decimals);
  const whole = amount / factor;
  const frac = (amount % factor).toString().padStart(decimals, "0");
  return `${whole.toLocaleString("en-US")}.${frac} ${ticker}`;
}

async function bip341TapLeafHash(script: Uint8Array, leafVersion = 0xc0): Promise<Uint8Array> {
  const tagBytes = new TextEncoder().encode("TapLeaf");
  const tagHash = new Uint8Array(await crypto.subtle.digest("SHA-256", tagBytes));
  const varint = encodeCompactSize(script.length);
  const msg = new Uint8Array(tagHash.length * 2 + 1 + varint.length + script.length);
  msg.set(tagHash, 0);
  msg.set(tagHash, tagHash.length);
  msg[tagHash.length * 2] = leafVersion;
  msg.set(varint, tagHash.length * 2 + 1);
  msg.set(script, tagHash.length * 2 + 1 + varint.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", msg));
}

function encodeCompactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) {
    const out = new Uint8Array(3);
    out[0] = 0xfd;
    new DataView(out.buffer).setUint16(1, n, true);
    return out;
  }
  const out = new Uint8Array(5);
  out[0] = 0xfe;
  new DataView(out.buffer).setUint32(1, n, true);
  return out;
}

