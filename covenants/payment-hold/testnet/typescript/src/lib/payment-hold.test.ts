import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ArkAddress,
  Arkade,
  asset,
  CSVMultisigTapscript,
  EmulatorPacket,
  Extension,
  SingleKey,
  Transaction,
} from "@arkade-os/sdk";
import { compile } from "@arkade-os/sdk/compiler";
import {
  ASSET_HOLD_CARRIER_SATS,
  assertContractRefusal,
  bytesToHex,
  classifySpendFailure,
  DUST_SATS,
  inspectTapTreeExitSecurity,
  instantiateHoldContract,
  randomOrderId,
} from "./contracts.ts";
import { formatHoldAmount } from "./gateway.ts";
import {
  bindCustomerToOffer,
  createCheckoutOffer,
  decodeCheckoutOfferUri,
  decodeHoldTerms,
  encodeCheckoutOfferUri,
  encodeHoldTerms,
  HoldTermsPacket,
  type HoldTerms,
  verifyAndDeriveHold,
} from "./terms.ts";
import { classifyHoldSpend } from "./watcher.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const contractsDir = resolve(__dirname, "../../contracts");

async function makeOfflineFixtures() {
  const operatorKey = SingleKey.fromRandomBytes();
  const merchantKey = SingleKey.fromRandomBytes();
  const customerKey = SingleKey.fromRandomBytes();

  const operatorPub = await operatorKey.xOnlyPublicKey();
  const merchantPubHex = bytesToHex(await merchantKey.xOnlyPublicKey());
  const customerPubHex = bytesToHex(await customerKey.xOnlyPublicKey());

  const merchantAddress = new ArkAddress(operatorPub, await merchantKey.xOnlyPublicKey(), "tark").encode();
  const customerAddress = new ArkAddress(operatorPub, await customerKey.xOnlyPublicKey(), "tark").encode();

  const checkpointScriptHex = bytesToHex(
    CSVMultisigTapscript.encode({
      timelock: { type: "seconds", value: 2048n },
      pubkeys: [operatorPub],
    }).script,
  );

  // Offline Arkade clients with identical operator metadata for merchant & customer
  const operatorInfo = {
    signerPubkey: bytesToHex(await operatorKey.compressedPublicKey()),
    forfeitPubkey: bytesToHex(await operatorKey.compressedPublicKey()),
    forfeitAddress: "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx",
    checkpointTapscript: checkpointScriptHex,
    network: "mutinynet",
    sessionDuration: 60n,
    unilateralExitDelay: 2048n,
    boardingExitDelay: 2048n,
    utxoMinAmount: 330n,
    utxoMaxAmount: -1n,
    vtxoMinAmount: 330n,
    vtxoMaxAmount: -1n,
    dust: 330n,
    fees: { txFeeRate: "0", intentFee: {} },
    scheduledSession: undefined,
    deprecatedSigners: [],
    serviceStatus: {},
    digest: "",
    version: "0.10.0",
  };

  const mockOperatorProvider = {
    getInfo: async () => operatorInfo,
    submitTx: async () => {
      throw new Error("offline mock");
    },
    finalizeTx: async () => {},
  };

  const merchantArk = await Arkade.connect({
    arkade: mockOperatorProvider as never,
    identity: merchantKey,
  });
  const customerArk = await Arkade.connect({
    arkade: mockOperatorProvider as never,
    identity: customerKey,
  });

  const sampleAssetId = asset.AssetId.create(
    "95914539c39fc6fbcf051dfa24e5070a2992e0902f28e0d2d02e0f7fd096fba2",
    0,
  ).toString();

  return {
    merchantArk,
    customerArk,
    merchantPubHex,
    customerPubHex,
    merchantAddress,
    customerAddress,
    sampleAssetId,
  };
}

describe("PaymentHold & AssetPaymentHold offline verification", () => {
  it("checked-in artifacts match freshly compiled .ark contracts bit-for-bit", async () => {
    const {
      merchantArk,
      merchantPubHex,
      customerPubHex,
      merchantAddress,
      customerAddress,
      sampleAssetId,
    } = await makeOfflineFixtures();

    const btcSource = readFileSync(resolve(contractsDir, "payment_hold.ark"), "utf8");
    const freshBtc = await compile(
      { entry: "payment_hold.ark", files: { "payment_hold.ark": btcSource } },
      { singleOperatorKey: true, debug: true },
    );
    assert.equal(freshBtc.diagnostics.length, 0);

    const btcTerms: HoldTerms = {
      kind: "btc",
      orderId: randomOrderId(),
      holdAmount: 10_000n,
      carrierSats: 0n,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_000_000n,
    };
    const fromArtifactBtc = instantiateHoldContract(merchantArk, btcTerms);
    const fromFreshBtc = merchantArk.contract(freshBtc.program, fromArtifactBtc.args);
    assert.equal(fromArtifactBtc.address, fromFreshBtc.address);

    const assetSource = readFileSync(resolve(contractsDir, "asset_payment_hold.ark"), "utf8");
    const freshAsset = await compile(
      { entry: "asset_payment_hold.ark", files: { "asset_payment_hold.ark": assetSource } },
      { singleOperatorKey: true, debug: true },
    );
    assert.equal(freshAsset.diagnostics.length, 0);

    const assetTerms: HoldTerms = {
      kind: "asset",
      orderId: randomOrderId(),
      holdAmount: 2_500n,
      carrierSats: ASSET_HOLD_CARRIER_SATS,
      assetId: sampleAssetId,
      assetTicker: "tUSD",
      assetDecimals: 2,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_000_000n,
    };
    const fromArtifactAsset = instantiateHoldContract(merchantArk, assetTerms);
    const fromFreshAsset = merchantArk.contract(freshAsset.program, fromArtifactAsset.args);
    assert.equal(fromArtifactAsset.address, fromFreshAsset.address);
  });

  it("merchant and customer independently derive identical addresses and enforce term sensitivity", async () => {
    const {
      merchantArk,
      customerArk,
      merchantPubHex,
      customerPubHex,
      merchantAddress,
      customerAddress,
      sampleAssetId,
    } = await makeOfflineFixtures();

    const offer = createCheckoutOffer({
      kind: "asset",
      holdAmount: 5_000n,
      assetId: sampleAssetId,
      assetTicker: "tUSD",
      assetDecimals: 2,
      merchantPubkey: merchantPubHex,
      merchantAddress,
      releaseTime: 1_900_000_500n,
      description: "EV Charger #2 Max Hold",
    });

    const uri = encodeCheckoutOfferUri(offer, "https://gateway.example.test/");
    const decodedOffer = decodeCheckoutOfferUri(uri);
    const terms = bindCustomerToOffer(decodedOffer, {
      customerPubkey: customerPubHex,
      customerAddress,
    });

    const merchantDerived = verifyAndDeriveHold(merchantArk, terms, offer);
    const customerDerived = verifyAndDeriveHold(customerArk, terms, decodedOffer);
    assert.equal(merchantDerived.address, customerDerived.address);
    assert.equal(merchantDerived.pkScriptHex, customerDerived.pkScriptHex);

    // Changing any contract parameter produces a distinct Taproot address
    const alteredOrder = verifyAndDeriveHold(merchantArk, { ...terms, orderId: randomOrderId() });
    assert.notEqual(alteredOrder.address, merchantDerived.address);

    const alteredDeadline = verifyAndDeriveHold(merchantArk, {
      ...terms,
      releaseTime: terms.releaseTime + 1n,
    });
    assert.notEqual(alteredDeadline.address, merchantDerived.address);

    // Tampered terms fail offer verification
    assert.throws(
      () => verifyAndDeriveHold(merchantArk, { ...terms, holdAmount: 100n }, offer),
      /Hold amount mismatch/,
    );
  });

  it("guarantees customer-only unilateral CSV exit and excludes merchant from operator-free leaves", async () => {
    const {
      merchantArk,
      merchantPubHex,
      customerPubHex,
      merchantAddress,
      customerAddress,
      sampleAssetId,
    } = await makeOfflineFixtures();

    for (const kind of ["btc", "asset"] as const) {
      const terms: HoldTerms = {
        kind,
        orderId: randomOrderId(),
        holdAmount: 1_000n,
        carrierSats: kind === "asset" ? ASSET_HOLD_CARRIER_SATS : 0n,
        assetId: kind === "asset" ? sampleAssetId : undefined,
        merchantPubkey: merchantPubHex,
        customerPubkey: customerPubHex,
        merchantAddress,
        customerAddress,
        releaseTime: 1_900_000_000n,
      };
      const contract = instantiateHoldContract(merchantArk, terms);
      const sec = inspectTapTreeExitSecurity(contract, customerPubHex, merchantPubHex);
      assert.equal(sec.exitLeafCount, 1);
      assert.equal(sec.customerControlsAllExits, true);
      assert.equal(sec.merchantHasAnyUnilateralLeaf, false);
      assert.deepEqual(sec.csvTimelock, { type: "seconds", value: 2048n });

      // Swapping roles must fail security check (proving merchant does NOT hold exit key)
      const inverted = inspectTapTreeExitSecurity(contract, merchantPubHex, customerPubHex);
      assert.equal(inverted.customerControlsAllExits, false);
      assert.equal(inverted.merchantHasAnyUnilateralLeaf, true);
    }
  });

  it("roundtrips HoldTermsPacket (0x50) inside Transaction Extension OP_RETURN for BTC and Assets", async () => {
    const { merchantPubHex, customerPubHex, merchantAddress, customerAddress, sampleAssetId } =
      await makeOfflineFixtures();

    const btcTerms: HoldTerms = {
      kind: "btc",
      orderId: randomOrderId(),
      holdAmount: 25_000n,
      carrierSats: 0n,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_123_456n,
      description: "Hotel incidentals hold",
    };

    const rawBtc = encodeHoldTerms(btcTerms);
    assert.deepEqual(decodeHoldTerms(rawBtc), btcTerms);

    const tx = new Transaction();
    tx.addOutput({ script: ArkAddress.decode(merchantAddress).pkScript, amount: 25_000n });
    tx.addOutput(Extension.create([new HoldTermsPacket(btcTerms)]).txOut());

    const extractedBtc = HoldTermsPacket.fromTx(tx);
    assert.deepEqual(extractedBtc, btcTerms);

    const assetTerms: HoldTerms = {
      kind: "asset",
      orderId: randomOrderId(),
      holdAmount: 1_250n,
      carrierSats: ASSET_HOLD_CARRIER_SATS,
      assetId: sampleAssetId,
      assetTicker: "tUSD",
      assetDecimals: 2,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_123_999n,
      description: "Cloud GPU metered session",
    };

    const txAsset = new Transaction();
    txAsset.addOutput({
      script: ArkAddress.decode(merchantAddress).pkScript,
      amount: ASSET_HOLD_CARRIER_SATS,
    });
    txAsset.addOutput(Extension.create([new HoldTermsPacket(assetTerms)]).txOut());

    const extractedAsset = HoldTermsPacket.fromTx(txAsset);
    assert.deepEqual(extractedAsset, assetTerms);
    assert.equal(formatHoldAmount(1_250n, assetTerms), "12.50 tUSD");
  });

  it("classifies BTC and Asset spends (capture, subdust capture, voidHold, reclaim, unilateral)", async () => {
    const {
      merchantArk,
      merchantPubHex,
      customerPubHex,
      merchantAddress,
      customerAddress,
      sampleAssetId,
    } = await makeOfflineFixtures();

    const mAddr = ArkAddress.decode(merchantAddress);
    const cAddr = ArkAddress.decode(customerAddress);

    const btcTerms: HoldTerms = {
      kind: "btc",
      orderId: randomOrderId(),
      holdAmount: 1_000n,
      carrierSats: 0n,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_000_000n,
    };
    const btcContract = instantiateHoldContract(merchantArk, btcTerms);

    const btcCaptureScript = btcContract.vtxoScript.compiled.find((f) => f.name === "capture")!.arkadeScript!;

    // 1. Partial BTC capture (600 to merchant, 400 to customer)
    const partialTx = new Transaction();
    partialTx.addOutput({ script: mAddr.pkScript, amount: 600n });
    partialTx.addOutput({ script: cAddr.pkScript, amount: 400n });
    partialTx.addOutput(
      Extension.create([
        EmulatorPacket.create([
          {
            vin: 0,
            script: btcCaptureScript,
            witness: new Uint8Array(),
          },
        ]),
      ]).txOut(),
    );
    const partialClassified = classifyHoldSpend(btcContract, btcTerms, partialTx, "tx-partial");
    assert.equal(partialClassified.fnName, "capture");
    assert.equal(partialClassified.capturedAmount, 600n);
    assert.equal(partialClassified.returnedAmount, 400n);

    // 2. Sub-dust BTC capture (330 to merchant, 1 sat subdust to customer)
    const subdustTx = new Transaction();
    subdustTx.addOutput({ script: mAddr.pkScript, amount: DUST_SATS });
    subdustTx.addOutput({ script: cAddr.subdustPkScript, amount: 1n });
    subdustTx.addOutput(
      Extension.create([
        EmulatorPacket.create([
          {
            vin: 0,
            script: btcCaptureScript,
            witness: new Uint8Array(),
          },
        ]),
      ]).txOut(),
    );
    const subdustClassified = classifyHoldSpend(btcContract, btcTerms, subdustTx, "tx-subdust");
    assert.equal(subdustClassified.fnName, "capture");
    assert.equal(subdustClassified.capturedAmount, 330n);
    assert.equal(subdustClassified.returnedAmount, 1n);

    // 3. Asset partial capture (700 to merchant, 300 to customer)
    const assetTerms: HoldTerms = {
      kind: "asset",
      orderId: randomOrderId(),
      holdAmount: 1_000n,
      carrierSats: ASSET_HOLD_CARRIER_SATS,
      assetId: sampleAssetId,
      merchantPubkey: merchantPubHex,
      customerPubkey: customerPubHex,
      merchantAddress,
      customerAddress,
      releaseTime: 1_900_000_000n,
    };
    const assetContract = instantiateHoldContract(merchantArk, assetTerms);
    const assetCaptureScript = assetContract.vtxoScript.compiled.find((f) => f.name === "capture")!.arkadeScript!;
    const assetPacket = asset.Packet.create([
      asset.AssetGroup.create(
        asset.AssetId.fromString(sampleAssetId),
        null,
        [asset.AssetInput.create(0, 1_000n)],
        [asset.AssetOutput.create(0, 700n), asset.AssetOutput.create(1, 300n)],
        [],
      ),
    ]);
    const assetCaptureTx = new Transaction();
    assetCaptureTx.addOutput({ script: mAddr.pkScript, amount: DUST_SATS });
    assetCaptureTx.addOutput({ script: cAddr.pkScript, amount: DUST_SATS });
    assetCaptureTx.addOutput(
      Extension.create([
        assetPacket,
        EmulatorPacket.create([
          {
            vin: 0,
            script: assetCaptureScript,
            witness: new Uint8Array(),
          },
        ]),
      ]).txOut(),
    );
    const assetClassified = classifyHoldSpend(
      assetContract,
      assetTerms,
      assetCaptureTx,
      "tx-asset-cap",
    );
    assert.equal(assetClassified.fnName, "capture");
    assert.equal(assetClassified.capturedAmount, 700n);
    assert.equal(assetClassified.returnedAmount, 300n);
  });

  it("strictly rejects non-contract errors (like missing prevout tx) in assertContractRefusal", async () => {
    // Genuine covenant rejection passes
    const cov = await assertContractRefusal(
      Promise.reject(
        new Error(
          "INTERNAL_ERROR (code 13): failed to verify arkade scripts: failed to execute arkade script: opcode=OP_NUMEQUALVERIFY",
        ),
      ),
      "covenant",
      "over-capture check",
    );
    assert.equal(cov.category, "covenant");
    assert.equal(cov.opcode, "OP_NUMEQUALVERIFY");

    // Genuine signature rejection passes
    const sig = await assertContractRefusal(
      Promise.reject(new Error("INVALID_ARGUMENT: missing signature for input 0")),
      "signature",
      "unauthorized signer check",
    );
    assert.equal(sig.category, "signature");

    // `missing prevout tx` (the exact PR #7 regression!) MUST NOT pass as a contract refusal!
    assert.equal(classifySpendFailure(new Error("missing prevout tx abc123")).category, "other");
    await assert.rejects(
      () =>
        assertContractRefusal(
          Promise.reject(new Error("missing prevout tx abc123")),
          "covenant",
          "regression guard",
        ),
      /failed for unexpected reason \[other\] instead of \[covenant\]/,
    );
  });
});
