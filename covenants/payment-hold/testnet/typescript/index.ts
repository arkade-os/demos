import assert from "node:assert/strict";
import {
  Arkade,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  RestIndexerProvider,
  RestOperatorProvider,
  SingleKey,
  type VirtualCoin,
  Wallet,
} from "@arkade-os/sdk";
import {
  ASSET_HOLD_CARRIER_SATS,
  assertContractRefusal,
  bytesToHex,
  DUST_SATS,
  type HoldContract,
} from "./src/lib/contracts.ts";
import {
  authorizeHold,
  captureHold,
  findSpendableHoldCoin,
  ForbiddenSpends,
  formatHoldAmount,
  reclaimHold,
  verifyUnilateralExitGuarantees,
  voidHold,
} from "./src/lib/gateway.ts";
import {
  bindCustomerToOffer,
  createCheckoutOffer,
  type HoldTerms,
  restoreHoldFromPublicChain,
  verifyAndDeriveHold,
} from "./src/lib/terms.ts";
import { fetchHoldStatus, type HoldPhase, type HoldStatusSnapshot } from "./src/lib/watcher.ts";

const CUSTOMER_SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForHoldPhase(
  indexer: RestIndexerProvider,
  contract: HoldContract,
  terms: HoldTerms,
  expectedPhase: HoldPhase,
  maxAttempts = 12,
): Promise<HoldStatusSnapshot> {
  let last: HoldStatusSnapshot | undefined;
  for (let i = 0; i < maxAttempts; i++) {
    last = await fetchHoldStatus(indexer, contract, terms);
    if (last.phase === expectedPhase) return last;
    await sleep(500);
  }
  throw new Error(
    `Timed out waiting for phase "${expectedPhase}" at ${contract.address} (last: "${last?.phase}")`,
  );
}

async function waitUntilUnixTime(targetUnixSec: bigint): Promise<void> {
  while (BigInt(Math.floor(Date.now() / 1000)) <= targetUnixSec) {
    await sleep(500);
  }
  // Allow 1s buffer against operator clock skew
  await sleep(1000);
}

console.log("=== Arkade Payment Gateway — Authorize & Capture Hold Demo (Mutinynet) ===\n");

/** 1. Initialize Customer Wallet (shared demo mnemonic) & zero-balance Merchant Gateway */
const customerIdentity = MnemonicIdentity.fromMnemonic(CUSTOMER_SEED_PHRASE, { isMainnet: false });
const merchantIdentity = SingleKey.fromRandomBytes();

const operatorProvider = new RestOperatorProvider(OPERATOR_URL);
const indexer = new RestIndexerProvider(OPERATOR_URL);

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
  Arkade.connect({
    service: { operatorUrl: OPERATOR_URL },
    identity: customerIdentity,
  }),
  Arkade.connect({
    service: { operatorUrl: OPERATOR_URL },
    identity: merchantIdentity,
  }),
]);

const openHolds = new Map<string, { terms: HoldTerms; coin?: VirtualCoin }>();
let customerAddressForCleanup = "";
let mintedDemoAssetId = "";

try {
  const [customerAddress, merchantAddress, customerPubBytes, merchantPubBytes, initialBalance] =
    await Promise.all([
      customerWallet.getAddress(),
      merchantWallet.getAddress(),
      customerIdentity.xOnlyPublicKey(),
      merchantIdentity.xOnlyPublicKey(),
      customerWallet.getBalance(),
    ]);
  customerAddressForCleanup = customerAddress;

  const customerPubkey = bytesToHex(customerPubBytes);
  const merchantPubkey = bytesToHex(merchantPubBytes);

  console.log(`Customer address : ${customerAddress}`);
  console.log(`Customer balance : ${initialBalance.available} sats available`);
  console.log(`Merchant gateway : ${merchantAddress} (fresh zero-balance merchant)\n`);

  if (initialBalance.available < 2_500n) {
    throw new Error(
      `Customer wallet needs at least 2,500 sats available on Mutinynet (got ${initialBalance.available}) at ${customerAddress}`,
    );
  }

  // ===========================================================================
  // PART A — BITCOIN (SATS) PAYMENT HOLDS
  // ===========================================================================
  console.log("------------------------------------------------------------------------");
  console.log("1. BITCOIN HOLD: Independent Verification, Forbidden Spends & Capture");
  console.log("------------------------------------------------------------------------");

  const btcOffer = createCheckoutOffer({
    kind: "btc",
    holdAmount: 1_000n,
    merchantPubkey,
    merchantAddress,
    holdDurationSeconds: 600,
    description: "EV Fast Charger #4 — Max Hold",
  });
  const btcTerms = bindCustomerToOffer(btcOffer, { customerPubkey, customerAddress });

  const merchantDerivedBtc = verifyAndDeriveHold(merchantArk, btcTerms, btcOffer);
  const customerDerivedBtc = verifyAndDeriveHold(customerArk, btcTerms, btcOffer);
  assert.equal(merchantDerivedBtc.address, customerDerivedBtc.address);
  console.log(`Agreed contract  : ${merchantDerivedBtc.address}`);

  const btcAuth = await authorizeHold(customerWallet, customerArk, btcTerms);
  openHolds.set(btcTerms.orderId, { terms: btcTerms });
  console.log(`Authorized 1,000 sats hold: ${EXPLORER_URL}/tx/${btcAuth.txid}`);

  // Serverless public-chain restoration: Merchant restores terms purely from funding txid
  const restoredBtc = await restoreHoldFromPublicChain(
    merchantArk,
    indexer,
    btcAuth.txid,
    btcOffer,
  );
  assert.equal(restoredBtc.derivation.address, btcAuth.address);
  assert.equal(restoredBtc.fundedSats, 1_000n);
  console.log(
    `Restored from public chain tx -> order ${restoredBtc.terms.orderId.slice(0, 12)}…, funded=${restoredBtc.fundedSats} sats`,
  );

  const btcCoin = await findSpendableHoldCoin(merchantDerivedBtc.contract, btcTerms);
  const btcAuthStatus = await waitForHoldPhase(
    indexer,
    merchantDerivedBtc.contract,
    btcTerms,
    "authorized",
  );
  assert.equal(btcAuthStatus.phase, "authorized");

  // Forbidden BTC Spend 1: Customer attempts premature reclaim before releaseTime
  const earlyBtcErr = await assertContractRefusal(
    ForbiddenSpends.earlyReclaim(customerArk, btcTerms, btcCoin),
    "covenant",
    "BTC early reclaim before releaseTime",
    { expectedOpcode: "OP_VERIFY" },
  );
  console.log(`  [Refused as expected] Early reclaim -> ${earlyBtcErr.rawMessage}`);

  // Forbidden BTC Spend 2: Unauthorized party submits capture without merchant signature
  const unauthBtcErr = await assertContractRefusal(
    ForbiddenSpends.unauthorizedCaptureToOperator(
      customerArk,
      customerIdentity,
      operatorProvider,
      btcTerms,
      btcCoin,
    ),
    "signature",
    "BTC capture without merchant signature",
  );
  console.log(`  [Refused as expected] Unauthorized capture -> ${unauthBtcErr.rawMessage}`);

  // Forbidden BTC Spend 3: Merchant witnesses capture=600 but tries to take 670 sats on output 0
  const inflateBtcErr = await assertContractRefusal(
    ForbiddenSpends.overCaptureOutputInflation(merchantArk, btcTerms, btcCoin, 600n, 670n),
    "covenant",
    "BTC merchant taking more than witnessed captureAmount",
    { expectedOpcode: "OP_NUMEQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Output > captureAmount -> ${inflateBtcErr.rawMessage}`);

  // Forbidden BTC Spend 4: Merchant witnesses capture=1,500 (> 1,000 held) while output 0 is 1,000
  const exceedBtcErr = await assertContractRefusal(
    ForbiddenSpends.overCaptureOutputInflation(merchantArk, btcTerms, btcCoin, 1_500n, 1_000n),
    "covenant",
    "BTC captureAmount exceeding hold",
    { expectedOpcode: "OP_NUMEQUALVERIFY" },
  );
  console.log(`  [Refused as expected] captureAmount > held -> ${exceedBtcErr.rawMessage}`);

  // Forbidden BTC Spend 5: Merchant redirects the 400-sat remainder to merchantAddress
  const hijackBtcErr = await assertContractRefusal(
    ForbiddenSpends.redirectRemainderToMerchant(merchantArk, btcTerms, btcCoin, 600n),
    "covenant",
    "BTC remainder redirected to merchant",
    { expectedOpcode: "OP_EQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Remainder redirect -> ${hijackBtcErr.rawMessage}`);

  // Valid Partial BTC Capture: 600 sats to merchant, 400 sats returned to customer in SAME tx
  const btcCapture = await captureHold(merchantArk, btcTerms, 600n, btcCoin);
  openHolds.delete(btcTerms.orderId);
  console.log(
    `Captured 600 sats & returned 400 sats in same tx: ${EXPLORER_URL}/tx/${btcCapture.txid}`,
  );
  const btcCapturedSnap = await waitForHoldPhase(
    indexer,
    merchantDerivedBtc.contract,
    btcTerms,
    "captured",
  );
  assert.equal(btcCapturedSnap.settlement?.capturedAmount, 600n);
  assert.equal(btcCapturedSnap.settlement?.returnedAmount, 400n);
  console.log(
    `Watcher classified spend -> phase=${btcCapturedSnap.phase}, merchant=${btcCapturedSnap.settlement?.capturedAmount} sats, customer=${btcCapturedSnap.settlement?.returnedAmount} sats\n`,
  );

  // ---------------------------------------------------------------------------
  // 2. BITCOIN SUB-DUST REMAINDER CAPTURE + OPERATOR-UNAVAILABLE EXIT PROOF
  // ---------------------------------------------------------------------------
  console.log("------------------------------------------------------------------------");
  console.log("2. BITCOIN SUB-DUST REMAINDER (331 hold -> 330 capture + 1 sat subdust)");
  console.log("------------------------------------------------------------------------");

  const subdustTerms = bindCustomerToOffer(
    createCheckoutOffer({
      kind: "btc",
      holdAmount: DUST_SATS + 1n, // 331 sats
      merchantPubkey,
      merchantAddress,
      holdDurationSeconds: 600,
      description: "Sub-dust precision check",
    }),
    { customerPubkey, customerAddress },
  );
  const subdustAuth = await authorizeHold(customerWallet, customerArk, subdustTerms);
  openHolds.set(subdustTerms.orderId, { terms: subdustTerms });
  console.log(`Authorized 331 sats hold: ${EXPLORER_URL}/tx/${subdustAuth.txid}`);
  const subdustCoin = await findSpendableHoldCoin(subdustAuth.contract, subdustTerms);

  // Forbidden Spend: Merchant tries to pocket the 1 sub-dust satoshi (out0 = 331 while capture = 330)
  const subdustTheftErr = await assertContractRefusal(
    ForbiddenSpends.overCaptureOutputInflation(
      merchantArk,
      subdustTerms,
      subdustCoin,
      DUST_SATS,
      DUST_SATS + 1n,
    ),
    "covenant",
    "BTC sub-dust rounding theft",
    { expectedOpcode: "OP_NUMEQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Sub-dust rounding theft -> ${subdustTheftErr.rawMessage}`);

  const subdustCap = await captureHold(merchantArk, subdustTerms, DUST_SATS, subdustCoin);
  openHolds.delete(subdustTerms.orderId);
  console.log(
    `Captured 330 sats & returned 1 sat subdust to customer: ${EXPLORER_URL}/tx/${subdustCap.txid}`,
  );
  const subdustCapturedSnap = await waitForHoldPhase(
    indexer,
    subdustAuth.contract,
    subdustTerms,
    "captured",
  );
  assert.equal(subdustCapturedSnap.settlement?.capturedAmount, DUST_SATS);
  assert.equal(subdustCapturedSnap.settlement?.returnedAmount, 1n);
  console.log(
    `Watcher classified subdust spend -> phase=${subdustCapturedSnap.phase}, merchant=${subdustCapturedSnap.settlement?.capturedAmount} sats, customer=${subdustCapturedSnap.settlement?.returnedAmount} sat (subdust)\n`,
  );

  // ---------------------------------------------------------------------------
  // 3. BITCOIN VOID, UNILATERAL EXIT ASYMMETRY, AND TIMELOCKED RECLAIM
  // ---------------------------------------------------------------------------
  console.log("------------------------------------------------------------------------");
  console.log("3. BITCOIN UNILATERAL EXIT PROOF, VOID, AND EXPIRED RECLAIM");
  console.log("------------------------------------------------------------------------");

  const voidBtcTerms = bindCustomerToOffer(
    createCheckoutOffer({
      kind: "btc",
      holdAmount: 600n,
      merchantPubkey,
      merchantAddress,
      holdDurationSeconds: 600,
      description: "Canceled fuel session",
    }),
    { customerPubkey, customerAddress },
  );
  const voidBtcAuth = await authorizeHold(customerWallet, customerArk, voidBtcTerms);
  openHolds.set(voidBtcTerms.orderId, { terms: voidBtcTerms });
  console.log(`Authorized 600 sats hold: ${EXPLORER_URL}/tx/${voidBtcAuth.txid}`);
  const voidBtcCoin = await findSpendableHoldCoin(voidBtcAuth.contract, voidBtcTerms);

  // Verify Operator-Unavailable Recovery Asymmetry on this live unsettled hold coin!
  const exitProof = await verifyUnilateralExitGuarantees({
    customerWallet,
    merchantWallet,
    customerArk,
    merchantArk,
    customerIdentity,
    merchantIdentity,
    indexer,
    terms: voidBtcTerms,
    holdCoin: voidBtcCoin,
  });
  console.log(
    `Unilateral exit check -> customer paths=${JSON.stringify(exitProof.customerExitPaths)} (CSV=${exitProof.csvTimelock?.value}s, signed L1 tx=${exitProof.customerSignedL1TxVsize} vB, unroll graph=${exitProof.customerEstimate?.txCount} txs)`,
  );
  console.log(
    `Unilateral exit check -> merchant paths=${JSON.stringify(exitProof.merchantExitPaths)} (L1 unilateral blocked: "${exitProof.merchantUnilateralSignError}"; L1 capture without operator blocked: "${exitProof.merchantCaptureOnchainError}")`,
  );

  // Forbidden Spend: Merchant tries to redirect voidHold() to merchantAddress
  const badVoidBtcErr = await assertContractRefusal(
    ForbiddenSpends.redirectVoidToMerchant(merchantArk, voidBtcTerms, voidBtcCoin),
    "covenant",
    "BTC void redirected to merchant",
    { expectedOpcode: "OP_EQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Void redirect -> ${badVoidBtcErr.rawMessage}`);

  // Valid Void: Full 600 sats return to customer
  const btcVoided = await voidHold(merchantArk, voidBtcTerms, voidBtcCoin);
  openHolds.delete(voidBtcTerms.orderId);
  console.log(`Voided hold (600 sats returned to customer): ${EXPLORER_URL}/tx/${btcVoided.txid}`);
  const btcVoidSnap = await waitForHoldPhase(indexer, voidBtcAuth.contract, voidBtcTerms, "voided");
  assert.equal(btcVoidSnap.settlement?.returnedAmount, 600n);

  // Expired Reclaim: Short 3-second deadline -> customer reclaims after expiry
  const shortBtcTerms = bindCustomerToOffer(
    createCheckoutOffer({
      kind: "btc",
      holdAmount: 600n,
      merchantPubkey,
      merchantAddress,
      holdDurationSeconds: 3,
      description: "Unattended merchant hold",
    }),
    { customerPubkey, customerAddress },
  );
  const shortBtcAuth = await authorizeHold(customerWallet, customerArk, shortBtcTerms);
  openHolds.set(shortBtcTerms.orderId, { terms: shortBtcTerms });
  console.log(
    `Authorized 600 sats short-deadline hold (releaseTime=${shortBtcTerms.releaseTime}): ${EXPLORER_URL}/tx/${shortBtcAuth.txid}`,
  );
  const shortBtcCoin = await findSpendableHoldCoin(shortBtcAuth.contract, shortBtcTerms);
  await waitUntilUnixTime(shortBtcTerms.releaseTime);

  const btcReclaimed = await reclaimHold(customerArk, shortBtcTerms, shortBtcCoin);
  openHolds.delete(shortBtcTerms.orderId);
  console.log(
    `Customer reclaimed expired hold (600 sats): ${EXPLORER_URL}/tx/${btcReclaimed.txid}`,
  );
  const btcReclaimSnap = await waitForHoldPhase(
    indexer,
    shortBtcAuth.contract,
    shortBtcTerms,
    "reclaimed",
  );
  assert.equal(btcReclaimSnap.settlement?.returnedAmount, 600n);
  console.log(`Watcher classified spend -> phase=${btcReclaimSnap.phase}\n`);

  // ===========================================================================
  // PART B — ARKADE ASSET PAYMENT HOLDS
  // ===========================================================================
  console.log("------------------------------------------------------------------------");
  console.log("4. ARKADE ASSET HOLD: Issue Demo Stablecoin, Forbidden Spends & Capture");
  console.log("------------------------------------------------------------------------");

  const issued = await customerWallet.assetManager.issue({
    amount: 1_000n, // 10.00 tUSD
    metadata: {
      name: "Gateway Demo USD",
      ticker: "tUSD",
      decimals: 2,
    },
  });
  const demoAssetId = issued.assetId;
  mintedDemoAssetId = demoAssetId;
  console.log(
    `Issued 10.00 tUSD (${demoAssetId}): ${EXPLORER_URL}/tx/${issued.arkTxId}\n`,
  );
  await sleep(600);

  const assetOffer = createCheckoutOffer({
    kind: "asset",
    assetId: demoAssetId,
    assetTicker: "tUSD",
    assetDecimals: 2,
    holdAmount: 500n, // 5.00 tUSD max hold
    carrierSats: ASSET_HOLD_CARRIER_SATS,
    merchantPubkey,
    merchantAddress,
    holdDurationSeconds: 600,
    description: "API Inference Metered Session ($5.00 max)",
  });
  const assetTerms = bindCustomerToOffer(assetOffer, { customerPubkey, customerAddress });

  const merchantDerivedAsset = verifyAndDeriveHold(merchantArk, assetTerms, assetOffer);
  const customerDerivedAsset = verifyAndDeriveHold(customerArk, assetTerms, assetOffer);
  assert.equal(merchantDerivedAsset.address, customerDerivedAsset.address);
  console.log(`Agreed asset hold contract: ${merchantDerivedAsset.address}`);

  const assetAuth = await authorizeHold(customerWallet, customerArk, assetTerms);
  openHolds.set(assetTerms.orderId, { terms: assetTerms });
  console.log(
    `Authorized ${formatHoldAmount(500n, assetTerms)} (+ ${ASSET_HOLD_CARRIER_SATS} carrier sats): ${EXPLORER_URL}/tx/${assetAuth.txid}`,
  );

  // Restore Asset Hold from public chain tx alone
  const restoredAsset = await restoreHoldFromPublicChain(
    merchantArk,
    indexer,
    assetAuth.txid,
    assetOffer,
  );
  assert.equal(restoredAsset.derivation.address, assetAuth.address);
  assert.equal(restoredAsset.fundedAssetAmount, 500n);
  console.log(
    `Restored asset hold from public chain -> funded=${formatHoldAmount(restoredAsset.fundedAssetAmount!, restoredAsset.terms)}`,
  );

  const assetCoin = await findSpendableHoldCoin(merchantDerivedAsset.contract, assetTerms);

  // Forbidden Asset Spend 1: Early reclaim before releaseTime
  const earlyAssetErr = await assertContractRefusal(
    ForbiddenSpends.earlyReclaim(customerArk, assetTerms, assetCoin),
    "covenant",
    "Asset early reclaim before releaseTime",
    { expectedOpcode: "OP_VERIFY" },
  );
  console.log(`  [Refused as expected] Asset early reclaim -> ${earlyAssetErr.rawMessage}`);

  // Forbidden Asset Spend 2: Unauthorized capture without merchant signature
  const unauthAssetErr = await assertContractRefusal(
    ForbiddenSpends.unauthorizedCaptureToOperator(
      customerArk,
      customerIdentity,
      operatorProvider,
      assetTerms,
      assetCoin,
    ),
    "signature",
    "Asset capture without merchant signature",
  );
  console.log(`  [Refused as expected] Asset unauthorized capture -> ${unauthAssetErr.rawMessage}`);

  // Forbidden Asset Spend 3: Merchant witnesses 320 tUSD but inflates output 0 to 420 tUSD
  const inflateAssetErr = await assertContractRefusal(
    ForbiddenSpends.overCaptureOutputInflation(merchantArk, assetTerms, assetCoin, 320n, 420n),
    "covenant",
    "Asset output exceeding witnessed captureAmount",
    { expectedOpcode: "OP_NUMEQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Asset over-capture -> ${inflateAssetErr.rawMessage}`);

  // Forbidden Asset Spend 4: Merchant redirects remaining 180 tUSD change to merchantAddress
  const hijackAssetErr = await assertContractRefusal(
    ForbiddenSpends.redirectRemainderToMerchant(merchantArk, assetTerms, assetCoin, 320n),
    "covenant",
    "Asset remainder redirected to merchant",
    { expectedOpcode: "OP_EQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Asset remainder redirect -> ${hijackAssetErr.rawMessage}`);

  // Valid Partial Asset Capture: 3.20 tUSD to merchant, 1.80 tUSD returned to customer in SAME tx
  const assetCapture = await captureHold(merchantArk, assetTerms, 320n, assetCoin);
  openHolds.delete(assetTerms.orderId);
  console.log(
    `Captured ${formatHoldAmount(320n, assetTerms)} & returned ${formatHoldAmount(180n, assetTerms)} in same tx: ${EXPLORER_URL}/tx/${assetCapture.txid}`,
  );
  const assetCapturedSnap = await waitForHoldPhase(
    indexer,
    merchantDerivedAsset.contract,
    assetTerms,
    "captured",
  );
  assert.equal(assetCapturedSnap.settlement?.capturedAmount, 320n);
  assert.equal(assetCapturedSnap.settlement?.returnedAmount, 180n);
  console.log(
    `Watcher classified asset spend -> phase=${assetCapturedSnap.phase}, merchant=${formatHoldAmount(assetCapturedSnap.settlement!.capturedAmount, assetTerms)}, customer=${formatHoldAmount(assetCapturedSnap.settlement!.returnedAmount, assetTerms)}\n`,
  );

  // ---------------------------------------------------------------------------
  // 5. ARKADE ASSET VOID AND TIMELOCKED RECLAIM
  // ---------------------------------------------------------------------------
  console.log("------------------------------------------------------------------------");
  console.log("5. ARKADE ASSET VOID AND TIMELOCKED RECLAIM");
  console.log("------------------------------------------------------------------------");

  const voidAssetTerms = bindCustomerToOffer(
    createCheckoutOffer({
      kind: "asset",
      assetId: demoAssetId,
      assetTicker: "tUSD",
      assetDecimals: 2,
      holdAmount: 250n, // 2.50 tUSD
      merchantPubkey,
      merchantAddress,
      holdDurationSeconds: 600,
      description: "Canceled asset order",
    }),
    { customerPubkey, customerAddress },
  );
  const voidAssetAuth = await authorizeHold(customerWallet, customerArk, voidAssetTerms);
  openHolds.set(voidAssetTerms.orderId, { terms: voidAssetTerms });
  console.log(
    `Authorized ${formatHoldAmount(250n, voidAssetTerms)} hold: ${EXPLORER_URL}/tx/${voidAssetAuth.txid}`,
  );
  const voidAssetCoin = await findSpendableHoldCoin(voidAssetAuth.contract, voidAssetTerms);

  // Forbidden Asset Void: Merchant tries to void assets to merchantAddress
  const badVoidAssetErr = await assertContractRefusal(
    ForbiddenSpends.redirectVoidToMerchant(merchantArk, voidAssetTerms, voidAssetCoin),
    "covenant",
    "Asset void redirected to merchant",
    { expectedOpcode: "OP_EQUALVERIFY" },
  );
  console.log(`  [Refused as expected] Asset void redirect -> ${badVoidAssetErr.rawMessage}`);

  const assetVoided = await voidHold(merchantArk, voidAssetTerms, voidAssetCoin);
  openHolds.delete(voidAssetTerms.orderId);
  console.log(
    `Voided asset hold (${formatHoldAmount(250n, voidAssetTerms)} + 660 carrier sats returned): ${EXPLORER_URL}/tx/${assetVoided.txid}`,
  );
  const assetVoidSnap = await waitForHoldPhase(
    indexer,
    voidAssetAuth.contract,
    voidAssetTerms,
    "voided",
  );
  assert.equal(assetVoidSnap.settlement?.returnedAmount, 250n);

  // Expired Asset Reclaim
  const shortAssetTerms = bindCustomerToOffer(
    createCheckoutOffer({
      kind: "asset",
      assetId: demoAssetId,
      assetTicker: "tUSD",
      assetDecimals: 2,
      holdAmount: 250n,
      merchantPubkey,
      merchantAddress,
      holdDurationSeconds: 3,
      description: "Expired asset hold",
    }),
    { customerPubkey, customerAddress },
  );
  const shortAssetAuth = await authorizeHold(customerWallet, customerArk, shortAssetTerms);
  openHolds.set(shortAssetTerms.orderId, { terms: shortAssetTerms });
  console.log(
    `Authorized short-deadline ${formatHoldAmount(250n, shortAssetTerms)} hold: ${EXPLORER_URL}/tx/${shortAssetAuth.txid}`,
  );
  const shortAssetCoin = await findSpendableHoldCoin(shortAssetAuth.contract, shortAssetTerms);
  await waitUntilUnixTime(shortAssetTerms.releaseTime);

  const assetReclaimed = await reclaimHold(customerArk, shortAssetTerms, shortAssetCoin);
  openHolds.delete(shortAssetTerms.orderId);
  console.log(
    `Customer reclaimed expired asset hold (${formatHoldAmount(250n, shortAssetTerms)}): ${EXPLORER_URL}/tx/${assetReclaimed.txid}`,
  );
  const assetReclaimSnap = await waitForHoldPhase(
    indexer,
    shortAssetAuth.contract,
    shortAssetTerms,
    "reclaimed",
  );
  assert.equal(assetReclaimSnap.settlement?.returnedAmount, 250n);
  console.log(`Watcher classified asset spend -> phase=${assetReclaimSnap.phase}\n`);

  // ---------------------------------------------------------------------------
  // 6. CLEANUP: Recycle captured demo funds & burn temporary asset
  // ---------------------------------------------------------------------------
  console.log("------------------------------------------------------------------------");
  console.log("6. RECYCLING DEMO FUNDS TO PRESERVE SHARED TESTNET WALLET");
  console.log("------------------------------------------------------------------------");
  await sleep(600);
  const merchantBal = await merchantWallet.getBalance();
  if (merchantBal.available >= DUST_SATS) {
    const merchantAssetAmt =
      merchantBal.assets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n;
    const returnTxid = await merchantWallet.send({
      address: customerAddress,
      amount: Number(merchantBal.available),
      assets:
        merchantAssetAmt > 0n ? [{ assetId: demoAssetId, amount: merchantAssetAmt }] : undefined,
    });
    console.log(
      `Returned ${merchantBal.available} sats + ${formatHoldAmount(merchantAssetAmt, assetTerms)} to customer: ${EXPLORER_URL}/tx/${returnTxid}`,
    );
  }

  await sleep(600);
  const customerBalBeforeBurn = await customerWallet.getBalance();
  const heldDemoAsset =
    customerBalBeforeBurn.assets.find((a) => a.assetId === demoAssetId)?.amount ?? 0n;
  if (heldDemoAsset > 0n) {
    const burnTxid = await customerWallet.assetManager.burn({
      assetId: demoAssetId,
      amount: heldDemoAsset,
    });
    console.log(`Burned temporary demo asset (${demoAssetId.slice(0, 16)}…): ${EXPLORER_URL}/tx/${burnTxid}`);
  }

  const finalBalance = await customerWallet.getBalance();
  console.log(`\nFinal customer wallet balance: ${finalBalance.available} sats available`);
  console.log("All Bitcoin and Arkade Asset payment hold flows & contract refusal checks PASSED.");
} finally {
  for (const [, entry] of openHolds) {
    try {
      await voidHold(merchantArk, entry.terms);
    } catch (cleanupErr) {
      console.warn(
        `[cleanup] Failed to void unsettled hold ${entry.terms.orderId}:`,
        cleanupErr instanceof Error ? cleanupErr.message : cleanupErr,
      );
    }
  }
  if (customerAddressForCleanup) {
    try {
      const mBal = await merchantWallet.getBalance();
      if (mBal.available >= DUST_SATS) {
        const mAssets = mBal.assets.filter((a) => a.amount > 0n);
        await merchantWallet.send({
          address: customerAddressForCleanup,
          amount: Number(mBal.available),
          assets: mAssets.length > 0 ? mAssets : undefined,
        });
      }
      if (mintedDemoAssetId) {
        const cBal = await customerWallet.getBalance();
        const rem = cBal.assets.find((a) => a.assetId === mintedDemoAssetId)?.amount ?? 0n;
        if (rem > 0n) {
          await customerWallet.assetManager.burn({ assetId: mintedDemoAssetId, amount: rem });
        }
      }
    } catch (cleanupErr) {
      console.warn(
        "[cleanup] Failed to recycle merchant funds or burn temporary asset:",
        cleanupErr instanceof Error ? cleanupErr.message : cleanupErr,
      );
    }
  }
  await Promise.all([
    customerWallet.dispose(),
    merchantWallet.dispose(),
    customerArk.dispose(),
    merchantArk.dispose(),
  ]);
}

process.exit(0);
