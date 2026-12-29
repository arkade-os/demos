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

type HoldContract = ReturnType<Arkade["contract"]>;

const DUST = BigInt(ASSET_CARRIER_SATS); // 330 sats
const ASSET_HOLD_SATS = DUST * 2n; // 660 sats (330 merchant + 330 customer remainder)
const MIN_CUSTOMER_SATS = DUST * 4n; // 1,320 sats covers peak hold + carrier + non-subdust change
// Shared public Mutinynet demo mnemonic — never send real value to this wallet.
const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

/** 1. Compile the Bitcoin and Arkade Asset `.ark` contracts directly from source. */
const __dirname = dirname(fileURLToPath(import.meta.url));
const arkFiles = Object.fromEntries(
  [
    "payment_hold_base.ark",
    "payment_hold.ark",
    "payment_hold_exit.ark",
    "asset_payment_hold_base.ark",
    "asset_payment_hold.ark",
    "asset_payment_hold_exit.ark",
  ].map((name) => [name, readFileSync(resolve(__dirname, name), "utf8")]),
);

async function compileEntry(entry: string) {
  const { program } = await compile({ entry, files: arkFiles }, { singleOperatorKey: true });
  return program;
}

const [paymentHold, paymentHoldExit, assetPaymentHold, assetPaymentHoldExit] = await Promise.all([
  compileEntry("payment_hold.ark"),
  compileEntry("payment_hold_exit.ark"),
  compileEntry("asset_payment_hold.ark"),
  compileEntry("asset_payment_hold_exit.ark"),
]);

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

function fullAssetPassThrough(assetId: string, amount: bigint) {
  return {
    assetId,
    inputs: [{ vin: 0, amount }],
    outputs: [{ vout: 0, amount }],
  };
}

function splitAsset(assetId: string, held: bigint, out0: bigint, out1: bigint) {
  return {
    assetId,
    inputs: [{ vin: 0, amount: held }],
    outputs: [
      { vout: 0, amount: out0 },
      { vout: 1, amount: out1 },
    ],
  };
}

async function waitForCoin(
  contract: HoldContract,
  txid: string,
  minSats: bigint,
  expectedAsset?: { assetId: string; amount: bigint },
): Promise<VirtualCoin> {
  for (let i = 0; i < 12; i++) {
    const now = { timestamp: new Date() };
    const coin = (await contract.getUtxos()).find(
      (c) =>
        c.txid === txid &&
        canSpendOffchain(c, now) &&
        BigInt(c.value) >= minSats &&
        (expectedAsset
          ? c.assets?.some(
              (a) =>
                a.assetId === expectedAsset.assetId && BigInt(a.amount) === expectedAsset.amount,
            )
          : !c.assets?.length),
    );
    if (coin) return coin;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`No spendable hold coin found for ${txid} at ${contract.address}`);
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

async function initParty(identity: MnemonicIdentity | SingleKey) {
  const [wallet, ark, pubkey] = await Promise.all([
    Wallet.create({
      identity,
      operatorProvider: new RestOperatorProvider(OPERATOR_URL),
      settlementConfig: false,
      walletMode: "static",
      storage: {
        walletRepository: new InMemoryWalletRepository(),
        contractRepository: new InMemoryContractRepository(),
      },
    }),
    Arkade.connect({ service: { operatorUrl: OPERATOR_URL }, identity }),
    identity.xOnlyPublicKey(),
  ]);
  const address = await wallet.getAddress();
  return { wallet, ark, pubkey, address, decoded: ArkAddress.decode(address) };
}

/** 2. Initialize customer (shared demo wallet) and merchant (ephemeral keypair). */
const [customer, merchant] = await Promise.all([
  initParty(MnemonicIdentity.fromMnemonic(SEED_PHRASE, { isMainnet: false })),
  initParty(SingleKey.fromRandomBytes()),
]);

const baseParams = {
  merchantProgram: merchant.decoded.vtxoTaprootKey,
  customerProgram: customer.decoded.vtxoTaprootKey,
};

function holdTerms(ttlSeconds: bigint) {
  assert(ttlSeconds > 0n, "hold TTL must be positive");
  return {
    ...baseParams,
    orderId: randomOrderId(),
    releaseTime: BigInt(Math.floor(Date.now() / 1000)) + ttlSeconds,
  };
}

function exitHoldTerms(ttlSeconds: bigint) {
  return {
    ...holdTerms(ttlSeconds),
    merchantPubkey: merchant.pubkey,
    customerPubkey: customer.pubkey,
  };
}

function assertAddressOnlyHold(hold: HoldContract) {
  assert.equal(hold.vtxoScript.exitPaths().length, 0);
}

function assertCustomerOnlyUnilateralExit(hold: HoldContract) {
  const exitLeaves = hold.vtxoScript.exitPaths();
  assert.equal(exitLeaves.length, 1);
  assert.deepEqual(exitLeaves[0]!.params.pubkeys, [customer.pubkey]);
}

let demoAssetId: string | undefined;
const openVoids: Array<() => Promise<unknown>> = [];

async function waitForCustomerBalance(opts: {
  minPlainSats?: bigint;
  asset?: { assetId: string; minUnits: bigint };
}) {
  for (let i = 0; i < 12; i++) {
    const bal = await customer.wallet.getBalance();
    const plainOk = opts.minPlainSats === undefined || BigInt(bal.available) >= opts.minPlainSats;
    const units = opts.asset
      ? (bal.availableAssets.find((a) => a.assetId === opts.asset!.assetId)?.amount ?? 0n)
      : 0n;
    const assetOk = !opts.asset || units >= opts.asset.minUnits;
    if (plainOk && assetOk) return bal;
    await new Promise((r) => setTimeout(r, 400));
  }
  return customer.wallet.getBalance();
}

async function fundHold(
  merchantHold: HoldContract,
  sats: bigint,
  assetSpec?: { assetId: string; amount: bigint },
) {
  await waitForCustomerBalance(
    assetSpec
      ? { asset: { assetId: assetSpec.assetId, minUnits: assetSpec.amount } }
      : { minPlainSats: sats },
  );
  const txid = await customer.wallet.send({
    address: merchantHold.address,
    amount: Number(sats),
    assets: assetSpec ? [assetSpec] : undefined,
  });
  let settled = false;
  let discoveredCoin: VirtualCoin | undefined;
  openVoids.push(async () => {
    if (settled) return;
    const coin = discoveredCoin ?? (await waitForCoin(merchantHold, txid, sats, assetSpec));
    const builder = merchantHold.functions.voidHold().from(coin);
    if (assetSpec) builder.withAsset(fullAssetPassThrough(assetSpec.assetId, assetSpec.amount));
    await builder.to(customer.decoded.pkScript, sats).send();
    settled = true;
  });
  discoveredCoin = await waitForCoin(merchantHold, txid, sats, assetSpec);
  return {
    txid,
    coin: discoveredCoin,
    markSettled: () => {
      settled = true;
    },
  };
}

async function returnMerchantProceeds() {
  for (let attempt = 0; attempt < 2; attempt++) {
    const mBal = await merchant.wallet.getBalance();
    const mAssetAmt = demoAssetId
      ? (mBal.availableAssets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n)
      : 0n;
    const returnSats = BigInt(mBal.available) + (mAssetAmt > 0n ? DUST : 0n);
    if (returnSats >= DUST) {
      const beforeSats = BigInt((await customer.wallet.getBalance()).available);
      const txid = await merchant.wallet.send({
        address: customer.address,
        amount: Number(returnSats),
        assets:
          demoAssetId && mAssetAmt > 0n ? [{ assetId: demoAssetId, amount: mAssetAmt }] : undefined,
      });
      console.log(`Returned ${returnSats} sats to customer: ${EXPLORER_URL}/tx/${txid}`);
      const expectedSats = beforeSats + BigInt(mBal.available);
      for (let j = 0; j < 10; j++) {
        const cBal = await customer.wallet.getBalance();
        const cAssets = demoAssetId
          ? (cBal.availableAssets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n)
          : 0n;
        if (BigInt(cBal.available) >= expectedSats && cAssets >= mAssetAmt) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      return;
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
}

let exitCode = 0;
try {
  const { available } = await customer.wallet.getBalance();
  if (available < MIN_CUSTOMER_SATS) {
    throw new Error(
      `Customer wallet needs at least ${MIN_CUSTOMER_SATS} sats (available: ${available})`,
      { cause: customer.address },
    );
  }
  console.log(`Customer (shared demo wallet): ${customer.address} (${available} sats)`);
  console.log(`Merchant: ${merchant.address}\n`);

  // ===========================================================================
  // PART 1 — BITCOIN PAYMENT HOLDS (`payment_hold.ark`)
  // ===========================================================================
  console.log("=== 1. Bitcoin Payment Hold (payment_hold.ark) ===");

  /** 1a. Agree the hold from addresses alone; pubkeys optionally add customer unilateral exit. */
  const btcCaptureArgs = holdTerms(600n);
  const merchantBtcHold = merchant.ark.contract(paymentHold, btcCaptureArgs);
  const customerBtcHold = customer.ark.contract(paymentHold, btcCaptureArgs);
  assert.equal(merchantBtcHold.address, customerBtcHold.address);
  assertAddressOnlyHold(customerBtcHold);
  const btcExitArgs = exitHoldTerms(600n);
  const merchantBtcExitHold = merchant.ark.contract(paymentHoldExit, btcExitArgs);
  const customerBtcExitHold = customer.ark.contract(paymentHoldExit, btcExitArgs);
  assert.equal(merchantBtcExitHold.address, customerBtcExitHold.address);
  assertCustomerOnlyUnilateralExit(customerBtcExitHold);

  const btcAuth = await fundHold(merchantBtcHold, 990n);
  console.log(`Authorized 990 sats hold: ${EXPLORER_URL}/tx/${btcAuth.txid}`);

  /** 1b. Covenant refuses premature reclaim, over-capture, and remainder theft. */
  await expectCovenantRefusal(
    customerBtcHold.functions.reclaim().from(btcAuth.coin).to(customer.decoded.pkScript, 990n).send(),
    "OP_VERIFY",
  );
  await expectCovenantRefusal(
    merchantBtcHold.functions
      .capture({ arkadeScript: [600n] })
      .from(btcAuth.coin)
      .to([
        { script: merchant.decoded.pkScript, amount: 650n },
        { script: customer.decoded.pkScript, amount: 340n },
      ])
      .send(),
    "OP_NUMEQUALVERIFY",
  );
  await expectCovenantRefusal(
    merchantBtcHold.functions
      .capture({ arkadeScript: [600n] })
      .from(btcAuth.coin)
      .to([
        { script: merchant.decoded.pkScript, amount: 600n },
        { script: merchant.decoded.pkScript, amount: 390n },
      ])
      .send(),
    "OP_EQUALVERIFY",
  );

  /** 1c. Capture: merchant captures 600 sats and returns 390 sats to customer in the same tx. */
  const btcCapture = await merchantBtcHold.functions
    .capture({ arkadeScript: [600n] })
    .from(btcAuth.coin)
    .to([
      { script: merchant.decoded.pkScript, amount: 600n },
      { script: customer.decoded.pkScript, amount: 390n },
    ])
    .send();
  btcAuth.markSettled();
  console.log(`Captured 600 sats (+ 390 remainder to customer): ${EXPLORER_URL}/tx/${btcCapture.txid}`);
  await returnMerchantProceeds();

  /** 1d. Void: merchant voids a 600-sat hold (redirect to merchant is refused). */
  const btcVoidHold = merchant.ark.contract(paymentHold, holdTerms(600n));
  const btcVoidAuth = await fundHold(btcVoidHold, 600n);
  await expectCovenantRefusal(
    btcVoidHold.functions.voidHold().from(btcVoidAuth.coin).to(merchant.decoded.pkScript, 600n).send(),
    "OP_EQUALVERIFY",
  );
  const btcVoid = await btcVoidHold.functions
    .voidHold()
    .from(btcVoidAuth.coin)
    .to(customer.decoded.pkScript, 600n)
    .send();
  btcVoidAuth.markSettled();
  console.log(`Voided 600 sats back to customer: ${EXPLORER_URL}/tx/${btcVoid.txid}`);

  /** 1e. Reclaim: customer reclaims an expired 600-sat hold after `releaseTime`. */
  const btcReclaimArgs = holdTerms(3n);
  const btcReclaimHold = customer.ark.contract(paymentHold, btcReclaimArgs);
  const merchantBtcReclaimHold = merchant.ark.contract(paymentHold, btcReclaimArgs);
  const btcReclaimAuth = await fundHold(merchantBtcReclaimHold, 600n);

  while (BigInt(Math.floor(Date.now() / 1000)) <= btcReclaimArgs.releaseTime) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const btcReclaim = await btcReclaimHold.functions
    .reclaim()
    .from(btcReclaimAuth.coin)
    .to(customer.decoded.pkScript, 600n)
    .send();
  btcReclaimAuth.markSettled();
  console.log(`Reclaimed expired 600 sats hold: ${EXPLORER_URL}/tx/${btcReclaim.txid}\n`);

  // ===========================================================================
  // PART 2 — ARKADE ASSET PAYMENT HOLDS (`asset_payment_hold.ark`)
  // ===========================================================================
  console.log("=== 2. Arkade Asset Payment Hold (asset_payment_hold.ark) ===");

  /** 2a. Issue a temporary demo asset (500 units = 5.00 tUSD). */
  const issued = await customer.wallet.assetManager.issue({
    amount: 500n,
    metadata: { name: "Demo USD", ticker: "tUSD", decimals: 2 },
  });
  const issuedAssetId = issued.assetId;
  demoAssetId = issuedAssetId;
  console.log(`Issued 500 units of tUSD (${issuedAssetId}): ${EXPLORER_URL}/tx/${issued.arkTxId}`);
  const assetHoldFields = encodeAssetHoldArgs(issuedAssetId);

  /** 2b. Authorize: customer locks 500 asset units + 660 carrier sats into AssetPaymentHold. */
  const assetCaptureArgs = { ...holdTerms(600n), ...assetHoldFields };
  const merchantAssetHold = merchant.ark.contract(assetPaymentHold, assetCaptureArgs);
  const customerAssetHold = customer.ark.contract(assetPaymentHold, assetCaptureArgs);
  assert.equal(merchantAssetHold.address, customerAssetHold.address);
  assertAddressOnlyHold(customerAssetHold);
  const assetExitArgs = { ...exitHoldTerms(600n), ...assetHoldFields };
  const merchantAssetExitHold = merchant.ark.contract(assetPaymentHoldExit, assetExitArgs);
  const customerAssetExitHold = customer.ark.contract(assetPaymentHoldExit, assetExitArgs);
  assert.equal(merchantAssetExitHold.address, customerAssetExitHold.address);
  assertCustomerOnlyUnilateralExit(customerAssetExitHold);

  const assetAuth = await fundHold(merchantAssetHold, ASSET_HOLD_SATS, {
    assetId: issuedAssetId,
    amount: 500n,
  });
  console.log(`Authorized 500 tUSD units (+ 660 sats): ${EXPLORER_URL}/tx/${assetAuth.txid}`);

  /** 2c. Covenant refuses premature reclaim, asset over-capture, and asset remainder theft. */
  await expectCovenantRefusal(
    customerAssetHold.functions
      .reclaim()
      .from(assetAuth.coin)
      .withAsset(fullAssetPassThrough(issuedAssetId, 500n))
      .to(customer.decoded.pkScript, ASSET_HOLD_SATS)
      .send(),
    "OP_VERIFY",
  );
  await expectCovenantRefusal(
    merchantAssetHold.functions
      .capture({ arkadeScript: [300n] })
      .from(assetAuth.coin)
      .withAsset(splitAsset(issuedAssetId, 500n, 400n, 100n))
      .to([
        { script: merchant.decoded.pkScript, amount: DUST },
        { script: customer.decoded.pkScript, amount: DUST },
      ])
      .send(),
    "OP_NUMEQUALVERIFY",
  );
  await expectCovenantRefusal(
    merchantAssetHold.functions
      .capture({ arkadeScript: [300n] })
      .from(assetAuth.coin)
      .withAsset(splitAsset(issuedAssetId, 500n, 300n, 200n))
      .to([
        { script: merchant.decoded.pkScript, amount: DUST },
        { script: merchant.decoded.pkScript, amount: DUST },
      ])
      .send(),
    "OP_EQUALVERIFY",
  );

  /** 2d. Capture: merchant captures 300 units and returns 200 units to customer in the same tx. */
  const assetCapture = await merchantAssetHold.functions
    .capture({ arkadeScript: [300n] })
    .from(assetAuth.coin)
    .withAsset(splitAsset(issuedAssetId, 500n, 300n, 200n))
    .to([
      { script: merchant.decoded.pkScript, amount: DUST },
      { script: customer.decoded.pkScript, amount: DUST },
    ])
    .send();
  assetAuth.markSettled();
  console.log(
    `Captured 300 tUSD units (+ 200 remainder to customer): ${EXPLORER_URL}/tx/${assetCapture.txid}`,
  );

  /** 2e. Void: merchant voids a 200-unit asset hold (using the returned remainder) back to customer. */
  const assetVoidHold = merchant.ark.contract(assetPaymentHold, {
    ...holdTerms(600n),
    ...assetHoldFields,
  });
  const assetVoidAuth = await fundHold(assetVoidHold, ASSET_HOLD_SATS, {
    assetId: issuedAssetId,
    amount: 200n,
  });
  await expectCovenantRefusal(
    assetVoidHold.functions
      .voidHold()
      .from(assetVoidAuth.coin)
      .withAsset(fullAssetPassThrough(issuedAssetId, 200n))
      .to(merchant.decoded.pkScript, ASSET_HOLD_SATS)
      .send(),
    "OP_EQUALVERIFY",
  );
  const assetVoid = await assetVoidHold.functions
    .voidHold()
    .from(assetVoidAuth.coin)
    .withAsset(fullAssetPassThrough(issuedAssetId, 200n))
    .to(customer.decoded.pkScript, ASSET_HOLD_SATS)
    .send();
  assetVoidAuth.markSettled();
  console.log(`Voided 200 tUSD units back to customer: ${EXPLORER_URL}/tx/${assetVoid.txid}`);

  /** 2f. Reclaim: customer reclaims an expired 200-unit asset hold after `releaseTime`. */
  const assetReclaimArgs = { ...holdTerms(3n), ...assetHoldFields };
  const assetReclaimHold = customer.ark.contract(assetPaymentHold, assetReclaimArgs);
  const merchantAssetReclaimHold = merchant.ark.contract(assetPaymentHold, assetReclaimArgs);
  const assetReclaimAuth = await fundHold(merchantAssetReclaimHold, ASSET_HOLD_SATS, {
    assetId: issuedAssetId,
    amount: 200n,
  });

  while (BigInt(Math.floor(Date.now() / 1000)) <= assetReclaimArgs.releaseTime) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const assetReclaim = await assetReclaimHold.functions
    .reclaim()
    .from(assetReclaimAuth.coin)
    .withAsset(fullAssetPassThrough(issuedAssetId, 200n))
    .to(customer.decoded.pkScript, ASSET_HOLD_SATS)
    .send();
  assetReclaimAuth.markSettled();
  console.log(`Reclaimed expired 200 tUSD units: ${EXPLORER_URL}/tx/${assetReclaim.txid}\n`);
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  /** 3. Void any unsettled hold, return merchant balance to customer, and burn temporary asset. */
  while (openVoids.length > 0) {
    const fn = openVoids.pop()!;
    await fn().catch((err) => console.warn("Cleanup void warning:", err));
  }
  try {
    await returnMerchantProceeds();
    if (demoAssetId) {
      const cBal = await customer.wallet.getBalance();
      const held = cBal.availableAssets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n;
      if (held > 0n) {
        const burnTxid = await customer.wallet.assetManager.burn({
          assetId: demoAssetId,
          amount: held,
        });
        console.log(`Burned demo asset: ${EXPLORER_URL}/tx/${burnTxid}`);
      }
    }
    const finalBal = await waitForCustomerBalance({ minPlainSats: MIN_CUSTOMER_SATS });
    console.log(`Done. Customer available balance: ${finalBal.available} sats`);
  } catch (cleanupErr) {
    console.warn("Cleanup warning:", cleanupErr);
  }

  await Promise.all([
    customer.wallet.dispose(),
    merchant.wallet.dispose(),
    customer.ark.dispose(),
    merchant.ark.dispose(),
  ]);
}

process.exit(exitCode);
