import {
  DefaultVtxo,
  MnemonicIdentity,
  networks,
  RestOperatorProvider,
  UnifiedHTLC,
  type RelativeTimelock,
} from "@arkade-os/sdk";
import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

const ALICE_SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const BOB_SEED_PHRASE =
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const PREIMAGE =
  "c860df09616fa70b534e555fc42da51bb809b3eb524b75c002b4a92a931f1fb3" as const;
const REFUND_LOCKTIME = BigInt(Math.floor(Date.now() / 1000)) + 24n * 60n * 60n; // 24 hours from now
const AMOUNT = 10_000n as const; // sats

/** 1. Create sender + receiver identities */
const senderIdentity = MnemonicIdentity.fromMnemonic(ALICE_SEED_PHRASE, {
  isMainnet: false,
});
const receiverIdentity = MnemonicIdentity.fromMnemonic(BOB_SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Extract sender + receiver x-only public keys */
const senderPubkey = await senderIdentity.xOnlyPublicKey();
const receiverPubkey = await receiverIdentity.xOnlyPublicKey();

/** 3. Connect to operator */
const operator = new RestOperatorProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Extract operator x-only public key and exit delay */
const operatorPubkey = hex.decode(operatorInfo.signerPubkey).slice(1);
const exitDelay = {
  value: BigInt(operatorInfo.unilateralExitDelay),
  type: "seconds",
} as const satisfies RelativeTimelock;

/**
 * 5. Construct HTLC delays, as the swap client does
 * The claim delay is the operator's exit delay, rounded up to a multiple of 512 seconds,
 * and the solo refund opens 4096 seconds after it
 */
const claimDelay = {
  value: ((exitDelay.value + 511n) / 512n) * 512n,
  type: "seconds",
} as const satisfies RelativeTimelock;
const jointRefundDelay = claimDelay;
const soloRefundDelay = {
  value: claimDelay.value + 4096n,
  type: "seconds",
} as const satisfies RelativeTimelock;

/**
 * 6. Derive sender + receiver payout programs
 * The Taproot output key of each party's default address, which the
 * non-interactive refunds and claims must pay
 */
const payoutProgram = (pubKey: Uint8Array) =>
  new DefaultVtxo.Script({
    pubKey,
    serverPubKey: operatorPubkey,
    csvTimelock: exitDelay,
  }).tweakedPublicKey;
const senderScript = payoutProgram(senderPubkey);
const receiverScript = payoutProgram(receiverPubkey);

/** 7. Derive preimage hash */
const preimageHash = ripemd160(sha256(hex.decode(PREIMAGE)));

/** 8. Construct HTLC contract within Arkade */
const HTLC_OPTIONS = {
  rail: "arkade",
  sender: senderPubkey,
  receiver: receiverPubkey,
  operatorKey: operatorPubkey,
  preimageHash,
  refundLocktime: REFUND_LOCKTIME,
  claimDelay,
  jointRefundDelay,
  soloRefundDelay,
  senderScript,
  receiverScript,
  /** The fewest sats a non-interactive claim may pay the receiver */
  minClaimSat: AMOUNT,
  /** Within Arkade, a non-interactive claim leaves nothing for fees */
  claimFeeCapSat: 0n,
} as const satisfies UnifiedHTLC.Options;

const htlcScript = UnifiedHTLC.script(HTLC_OPTIONS);

/** 9. Log public keys, delays, preimage hash, refund locktime, payout programs, tweaked public key, script public key, and address */
console.log({
  senderPubkey: hex.encode(senderPubkey),
  receiverPubkey: hex.encode(receiverPubkey),
  operatorPubkey: hex.encode(operatorPubkey),
  claimDelay,
  jointRefundDelay,
  soloRefundDelay,
  preimageHash: hex.encode(preimageHash),
  refundLocktime: REFUND_LOCKTIME,
  senderScript: hex.encode(senderScript),
  receiverScript: hex.encode(receiverScript),
  minClaimSat: AMOUNT,
  tweakedPubKey: hex.encode(htlcScript.tweakedPublicKey),
  scriptPubKey: hex.encode(htlcScript.pkScript),
  address: htlcScript.address(networks.mutinynet.hrp, operatorPubkey).encode(),
});
