import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ArkAddress,
  Arkade,
  ASSET_CARRIER_SATS,
  asset,
  canSpendOffchain,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  RestOperatorProvider,
  SingleKey,
  type VirtualCoin,
  Wallet,
} from "@arkade-os/sdk";
import { compile } from "@arkade-os/sdk/compiler";

const DUST = BigInt(ASSET_CARRIER_SATS); // 330 sats
const ASSET_HOLD_SATS = DUST * 2n; // 660 sats (330 merchant + 330 customer remainder)
const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

/** 1. Compile the Bitcoin and Arkade Asset `.ark` contracts directly from source. */
const __dirname = dirname(fileURLToPath(import.meta.url));
const btcSource = readFileSync(resolve(__dirname, "payment_hold.ark"), "utf8");
const assetSource = readFileSync(resolve(__dirname, "asset_payment_hold.ark"), "utf8");

const { program: paymentHold } = await compile(
  { entry: "payment_hold.ark", files: { "payment_hold.ark": btcSource } },
  { singleOperatorKey: true },
);
const { program: assetPaymentHold } = await compile(
  { entry: "asset_payment_hold.ark", files: { "asset_payment_hold.ark": assetSource } },
  { singleOperatorKey: true },
);

function randomOrderId(): Uint8Array {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  if (bytes.every((b) => b === 0)) bytes[31] = 1;
  return bytes;
}

function encodeAssetHoldArgs(assetId: string) {
  const parsed = asset.AssetId.fromString(assetId);
  return {
    "holdAsset.txid": parsed.txid.slice().reverse(),
    "holdAsset.gidx": BigInt(parsed.groupIndex),
  };
}

async function waitForCoin(
  contract: ReturnType<Arkade["contract"]>,
  minSats: bigint,
): Promise<VirtualCoin> {
  for (let i = 0; i < 12; i++) {
    const now = { timestamp: new Date() };
    const coin = (await contract.getUtxos()).find(
      (c) => canSpendOffchain(c, now) && BigInt(c.value) >= minSats,
    );
    if (coin) return coin;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`No spendable hold coin found at ${contract.address}`);
}

async function expectCovenantRefusal(spend: Promise<unknown>, expectedOpcode: string) {
  await spend.then(
    () => {
      throw new Error("The covenant did not refuse this spend");
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !message.includes("failed to execute arkade script") ||
        !message.includes(`opcode=${expectedOpcode}`)
      ) {
        throw error;
      }
      console.log(`  Refused (${expectedOpcode}), as expected: ${message}`);
    },
  );
}

/** 2. Initialize customer (funded demo wallet) and merchant (fresh keypair). */
const customerIdentity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, { isMainnet: false });
const merchantIdentity = SingleKey.fromRandomBytes();

const [customerWallet, merchantWallet, customerArk, merchantArk] = await Promise.all([
  Wallet.create({
    identity: customerIdentity,
    operatorProvider: new RestOperatorProvider(OPERATOR_URL),
    settlementConfig: false,
    walletMode: "static",
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  }),
  Wallet.create({
    identity: merchantIdentity,
    operatorProvider: new RestOperatorProvider(OPERATOR_URL),
    settlementConfig: false,
    walletMode: "static",
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  }),
  Arkade.connect({ service: { operatorUrl: OPERATOR_URL }, identity: customerIdentity }),
  Arkade.connect({ service: { operatorUrl: OPERATOR_URL }, identity: merchantIdentity }),
]);

const [customerAddress, merchantAddress, customerPubkey, merchantPubkey] = await Promise.all([
  customerWallet.getAddress(),
  merchantWallet.getAddress(),
  customerIdentity.xOnlyPublicKey(),
  merchantIdentity.xOnlyPublicKey(),
]);
const customerAddr = ArkAddress.decode(customerAddress);
const merchantAddr = ArkAddress.decode(merchantAddress);

const baseParams = {
  merchantPubkey,
  customerPubkey,
  merchantProgram: merchantAddr.vtxoTaprootKey,
  customerProgram: customerAddr.vtxoTaprootKey,
};

let demoAssetId: string | undefined;
const openVoids: Array<() => Promise<unknown>> = [];

try {
  const { available } = await customerWallet.getBalance();
  if (available < 1_600n) {
    throw new Error(`Customer wallet needs at least 1,600 sats (available: ${available})`, {
      cause: customerAddress,
    });
  }
  console.log(`Customer: ${customerAddress} (${available} sats)`);
  console.log(`Merchant: ${merchantAddress}\n`);

  // ===========================================================================
  // PART 1 — BITCOIN PAYMENT HOLDS (`payment_hold.ark`)
  // ===========================================================================
  console.log("=== 1. Bitcoin Payment Hold (payment_hold.ark) ===");

  /** 1a. Agree on hold terms, verify derived address parity & customer-only unilateral exit. */
  const btcCaptureArgs = {
    ...baseParams,
    orderId: randomOrderId(),
    releaseTime: BigInt(Math.floor(Date.now() / 1000)) + 600n,
  };
  const merchantBtcHold = merchantArk.contract(paymentHold, btcCaptureArgs);
  const customerBtcHold = customerArk.contract(paymentHold, btcCaptureArgs);
  assert.equal(merchantBtcHold.address, customerBtcHold.address);

  const exitLeaves = customerBtcHold.vtxoScript.exitPaths();
  assert.equal(exitLeaves.length, 1);
  assert.deepEqual(exitLeaves[0]!.params.pubkeys, [customerPubkey]);

  /** 1b. Authorize: customer locks 1,000 sats into the hold contract. */
  const btcAuthTxid = await customerWallet.send({ address: customerBtcHold.address, amount: 1_000 });
  console.log(`Authorized 1,000 sats hold: ${EXPLORER_URL}/tx/${btcAuthTxid}`);
  const btcCoin = await waitForCoin(merchantBtcHold, 1_000n);
  openVoids.push(() =>
    merchantBtcHold.functions.voidHold().from(btcCoin).to(customerAddr.pkScript, 1_000n).send(),
  );

  /** 1c. Covenant refuses premature reclaim, over-capture, and remainder theft. */
  await expectCovenantRefusal(
    customerBtcHold.functions.reclaim().from(btcCoin).to(customerAddr.pkScript, 1_000n).send(),
    "OP_VERIFY",
  );
  await expectCovenantRefusal(
    merchantBtcHold.functions
      .capture({ arkadeScript: [600n] })
      .from(btcCoin)
      .to([
        { script: merchantAddr.pkScript, amount: 650n },
        { script: customerAddr.pkScript, amount: 350n },
      ])
      .send(),
    "OP_NUMEQUALVERIFY",
  );
  await expectCovenantRefusal(
    merchantBtcHold.functions
      .capture({ arkadeScript: [600n] })
      .from(btcCoin)
      .to([
        { script: merchantAddr.pkScript, amount: 600n },
        { script: merchantAddr.pkScript, amount: 400n },
      ])
      .send(),
    "OP_EQUALVERIFY",
  );

  /** 1d. Capture: merchant captures 600 sats and returns 400 sats to customer in the same tx. */
  const btcCapture = await merchantBtcHold.functions
    .capture({ arkadeScript: [600n] })
    .from(btcCoin)
    .to([
      { script: merchantAddr.pkScript, amount: 600n },
      { script: customerAddr.pkScript, amount: 400n },
    ])
    .send();
  openVoids.pop();
  console.log(`Captured 600 sats (+ 400 remainder to customer): ${EXPLORER_URL}/tx/${btcCapture.txid}`);

  /** 1e. Void: merchant voids a 600-sat hold (redirect to merchant is refused). */
  const btcVoidHold = merchantArk.contract(paymentHold, {
    ...baseParams,
    orderId: randomOrderId(),
    releaseTime: BigInt(Math.floor(Date.now() / 1000)) + 600n,
  });
  await customerWallet.send({ address: btcVoidHold.address, amount: 600 });
  const btcVoidCoin = await waitForCoin(btcVoidHold, 600n);
  openVoids.push(() =>
    btcVoidHold.functions.voidHold().from(btcVoidCoin).to(customerAddr.pkScript, 600n).send(),
  );

  await expectCovenantRefusal(
    btcVoidHold.functions.voidHold().from(btcVoidCoin).to(merchantAddr.pkScript, 600n).send(),
    "OP_EQUALVERIFY",
  );
  const btcVoid = await btcVoidHold.functions
    .voidHold()
    .from(btcVoidCoin)
    .to(customerAddr.pkScript, 600n)
    .send();
  openVoids.pop();
  console.log(`Voided 600 sats back to customer: ${EXPLORER_URL}/tx/${btcVoid.txid}`);

  /** 1f. Reclaim: customer reclaims an expired 600-sat hold after `releaseTime`. */
  const btcExpiry = BigInt(Math.floor(Date.now() / 1000)) + 3n;
  const btcReclaimArgs = {
    ...baseParams,
    orderId: randomOrderId(),
    releaseTime: btcExpiry,
  };
  const btcReclaimHold = customerArk.contract(paymentHold, btcReclaimArgs);
  const merchantBtcReclaimHold = merchantArk.contract(paymentHold, btcReclaimArgs);
  await customerWallet.send({ address: btcReclaimHold.address, amount: 600 });
  const btcReclaimCoin = await waitForCoin(btcReclaimHold, 600n);
  openVoids.push(() =>
    merchantBtcReclaimHold.functions
      .voidHold()
      .from(btcReclaimCoin)
      .to(customerAddr.pkScript, 600n)
      .send(),
  );

  while (BigInt(Math.floor(Date.now() / 1000)) <= btcExpiry) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const btcReclaim = await btcReclaimHold.functions
    .reclaim()
    .from(btcReclaimCoin)
    .to(customerAddr.pkScript, 600n)
    .send();
  openVoids.pop();
  console.log(`Reclaimed expired 600 sats hold: ${EXPLORER_URL}/tx/${btcReclaim.txid}\n`);

  // ===========================================================================
  // PART 2 — ARKADE ASSET PAYMENT HOLDS (`asset_payment_hold.ark`)
  // ===========================================================================
  console.log("=== 2. Arkade Asset Payment Hold (asset_payment_hold.ark) ===");

  /** 2a. Issue a temporary demo asset (1,000 units = 10.00 tUSD). */
  const issued = await customerWallet.assetManager.issue({
    amount: 1_000n,
    metadata: { name: "Demo USD", ticker: "tUSD", decimals: 2 },
  });
  const issuedAssetId = issued.assetId;
  demoAssetId = issuedAssetId;
  console.log(`Issued 1,000 units of tUSD (${issuedAssetId}): ${EXPLORER_URL}/tx/${issued.arkTxId}`);
  const assetHoldFields = encodeAssetHoldArgs(issuedAssetId);

  /** 2b. Authorize: customer locks 500 asset units + 660 carrier sats into AssetPaymentHold. */
  const assetCaptureArgs = {
    ...baseParams,
    ...assetHoldFields,
    orderId: randomOrderId(),
    releaseTime: BigInt(Math.floor(Date.now() / 1000)) + 600n,
  };
  const merchantAssetHold = merchantArk.contract(assetPaymentHold, assetCaptureArgs);
  const customerAssetHold = customerArk.contract(assetPaymentHold, assetCaptureArgs);
  assert.equal(merchantAssetHold.address, customerAssetHold.address);

  const assetAuthTxid = await customerWallet.send({
    address: customerAssetHold.address,
    amount: Number(ASSET_HOLD_SATS),
    assets: [{ assetId: issuedAssetId, amount: 500n }],
  });
  console.log(`Authorized 500 tUSD units (+ 660 sats): ${EXPLORER_URL}/tx/${assetAuthTxid}`);
  const assetCoin = await waitForCoin(merchantAssetHold, ASSET_HOLD_SATS);
  openVoids.push(() =>
    merchantAssetHold.functions
      .voidHold()
      .from(assetCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 500n }],
        outputs: [{ vout: 0, amount: 500n }],
      })
      .to(customerAddr.pkScript, ASSET_HOLD_SATS)
      .send(),
  );

  /** 2c. Covenant refuses premature reclaim, asset over-capture, and asset remainder theft. */
  await expectCovenantRefusal(
    customerAssetHold.functions
      .reclaim()
      .from(assetCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 500n }],
        outputs: [{ vout: 0, amount: 500n }],
      })
      .to(customerAddr.pkScript, ASSET_HOLD_SATS)
      .send(),
    "OP_VERIFY",
  );
  await expectCovenantRefusal(
    merchantAssetHold.functions
      .capture({ arkadeScript: [300n] })
      .from(assetCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 500n }],
        outputs: [
          { vout: 0, amount: 400n },
          { vout: 1, amount: 100n },
        ],
      })
      .to([
        { script: merchantAddr.pkScript, amount: DUST },
        { script: customerAddr.pkScript, amount: DUST },
      ])
      .send(),
    "OP_NUMEQUALVERIFY",
  );
  await expectCovenantRefusal(
    merchantAssetHold.functions
      .capture({ arkadeScript: [300n] })
      .from(assetCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 500n }],
        outputs: [
          { vout: 0, amount: 300n },
          { vout: 1, amount: 200n },
        ],
      })
      .to([
        { script: merchantAddr.pkScript, amount: DUST },
        { script: merchantAddr.pkScript, amount: DUST },
      ])
      .send(),
    "OP_EQUALVERIFY",
  );

  /** 2d. Capture: merchant captures 300 units and returns 200 units to customer in the same tx. */
  const assetCapture = await merchantAssetHold.functions
    .capture({ arkadeScript: [300n] })
    .from(assetCoin)
    .withAsset({
      assetId: issuedAssetId,
      inputs: [{ vin: 0, amount: 500n }],
      outputs: [
        { vout: 0, amount: 300n },
        { vout: 1, amount: 200n },
      ],
    })
    .to([
      { script: merchantAddr.pkScript, amount: DUST },
      { script: customerAddr.pkScript, amount: DUST },
    ])
    .send();
  openVoids.pop();
  console.log(
    `Captured 300 tUSD units (+ 200 remainder to customer): ${EXPLORER_URL}/tx/${assetCapture.txid}`,
  );

  /** 2e. Void: merchant voids a 250-unit asset hold back to customer (redirect refused). */
  const assetVoidHold = merchantArk.contract(assetPaymentHold, {
    ...baseParams,
    ...assetHoldFields,
    orderId: randomOrderId(),
    releaseTime: BigInt(Math.floor(Date.now() / 1000)) + 600n,
  });
  await customerWallet.send({
    address: assetVoidHold.address,
    amount: Number(ASSET_HOLD_SATS),
    assets: [{ assetId: issuedAssetId, amount: 250n }],
  });
  const assetVoidCoin = await waitForCoin(assetVoidHold, ASSET_HOLD_SATS);
  openVoids.push(() =>
    assetVoidHold.functions
      .voidHold()
      .from(assetVoidCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 250n }],
        outputs: [{ vout: 0, amount: 250n }],
      })
      .to(customerAddr.pkScript, ASSET_HOLD_SATS)
      .send(),
  );

  await expectCovenantRefusal(
    assetVoidHold.functions
      .voidHold()
      .from(assetVoidCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 250n }],
        outputs: [{ vout: 0, amount: 250n }],
      })
      .to(merchantAddr.pkScript, ASSET_HOLD_SATS)
      .send(),
    "OP_EQUALVERIFY",
  );
  const assetVoid = await assetVoidHold.functions
    .voidHold()
    .from(assetVoidCoin)
    .withAsset({
      assetId: issuedAssetId,
      inputs: [{ vin: 0, amount: 250n }],
      outputs: [{ vout: 0, amount: 250n }],
    })
    .to(customerAddr.pkScript, ASSET_HOLD_SATS)
    .send();
  openVoids.pop();
  console.log(`Voided 250 tUSD units back to customer: ${EXPLORER_URL}/tx/${assetVoid.txid}`);

  /** 2f. Reclaim: customer reclaims an expired 250-unit asset hold after `releaseTime`. */
  const assetExpiry = BigInt(Math.floor(Date.now() / 1000)) + 3n;
  const assetReclaimArgs = {
    ...baseParams,
    ...assetHoldFields,
    orderId: randomOrderId(),
    releaseTime: assetExpiry,
  };
  const assetReclaimHold = customerArk.contract(assetPaymentHold, assetReclaimArgs);
  const merchantAssetReclaimHold = merchantArk.contract(assetPaymentHold, assetReclaimArgs);
  await customerWallet.send({
    address: assetReclaimHold.address,
    amount: Number(ASSET_HOLD_SATS),
    assets: [{ assetId: issuedAssetId, amount: 250n }],
  });
  const assetReclaimCoin = await waitForCoin(assetReclaimHold, ASSET_HOLD_SATS);
  openVoids.push(() =>
    merchantAssetReclaimHold.functions
      .voidHold()
      .from(assetReclaimCoin)
      .withAsset({
        assetId: issuedAssetId,
        inputs: [{ vin: 0, amount: 250n }],
        outputs: [{ vout: 0, amount: 250n }],
      })
      .to(customerAddr.pkScript, ASSET_HOLD_SATS)
      .send(),
  );

  while (BigInt(Math.floor(Date.now() / 1000)) <= assetExpiry) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const assetReclaim = await assetReclaimHold.functions
    .reclaim()
    .from(assetReclaimCoin)
    .withAsset({
      assetId: issuedAssetId,
      inputs: [{ vin: 0, amount: 250n }],
      outputs: [{ vout: 0, amount: 250n }],
    })
    .to(customerAddr.pkScript, ASSET_HOLD_SATS)
    .send();
  openVoids.pop();
  console.log(`Reclaimed expired 250 tUSD units: ${EXPLORER_URL}/tx/${assetReclaim.txid}\n`);
} finally {
  /** 3. Void any unsettled hold, return merchant balance to customer, and burn temporary asset. */
  while (openVoids.length > 0) {
    const fn = openVoids.pop()!;
    await fn().catch((err) => console.warn("Cleanup void warning:", err));
  }
  try {
    await new Promise((r) => setTimeout(r, 600));
    const mBal = await merchantWallet.getBalance();
    const mAssetAmt = demoAssetId
      ? (mBal.availableAssets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n)
      : 0n;
    const returnSats = BigInt(mBal.available) + (mAssetAmt > 0n ? DUST : 0n);
    if (returnSats >= DUST) {
      const recycleTxid = await merchantWallet.send({
        address: customerAddress,
        amount: Number(returnSats),
        assets:
          demoAssetId && mAssetAmt > 0n
            ? [{ assetId: demoAssetId, amount: mAssetAmt }]
            : undefined,
      });
      console.log(
        `Returned ${returnSats} sats to customer: ${EXPLORER_URL}/tx/${recycleTxid}`,
      );
    }
    if (demoAssetId) {
      await new Promise((r) => setTimeout(r, 600));
      const cBal = await customerWallet.getBalance();
      const held = cBal.availableAssets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n;
      if (held > 0n) {
        const burnTxid = await customerWallet.assetManager.burn({
          assetId: demoAssetId,
          amount: held,
        });
        console.log(`Burned demo asset: ${EXPLORER_URL}/tx/${burnTxid}`);
      }
    }
    const finalBal = await customerWallet.getBalance();
    console.log(`Done. Customer available balance: ${finalBal.available} sats`);
  } catch (cleanupErr) {
    console.warn("Cleanup warning:", cleanupErr);
  }

  await Promise.all([
    customerWallet.dispose(),
    merchantWallet.dispose(),
    customerArk.dispose(),
    merchantArk.dispose(),
  ]);
}

process.exit(0);
