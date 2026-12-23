import {
  ExecutorContractHandler,
  MnemonicIdentity,
  networks,
  RestExecutorProvider,
  RestOperatorProvider,
  timelockToSequence,
  type RelativeTimelock,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";

/** Seconds before a batch expires that the executor renews an output */
const RENEWAL_WINDOW_SECONDS = 30 * 60;
/** The most one renewal may take from an output, in sats */
const MAX_FEE_SATS = 1_000;

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;

/** 1. Create user identity */
const userIdentity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Extract user compressed public key */
const userPubkey = await userIdentity.compressedPublicKey();

/** 3. Connect to operator */
const operator = new RestOperatorProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Extract operator x-only public key */
const operatorPubkey = hex.decode(operatorInfo.signerPubkey).slice(1);

/** 5. Extract operator exit timelock, and express it as a BIP 68 sequence */
const exitTimelock = {
  value: BigInt(operatorInfo.unilateralExitDelay),
  type: "seconds",
} as const satisfies RelativeTimelock;
const exitDelay = Number(timelockToSequence(exitTimelock));

/** 6. Connect to executor, and check that it serves this operator */
const executor = new RestExecutorProvider(EXECUTOR_URL);
const executorInfo = await executor.getInfo();

if (
  executorInfo.operatorPubkey.slice(2).toLowerCase() !==
  hex.encode(operatorPubkey)
) {
  throw new Error("The executor serves a different operator");
}

/** 7. Construct the taptree of the executor's renewal contract
 *
 * `registerRenewal` gives a wallet the same contract for these params. The
 * owner and the operator spend it together through `collabSpend`, and the
 * executor renews it through `renew`. If the operator is unavailable, the
 * owner can spend it alone through `exit` once the exit delay passes.
 */
const renewalTapTree = ExecutorContractHandler.createScript(
  ExecutorContractHandler.serializeParams({
    template: "renewal",
    owner: userPubkey,
    exitDelay,
    renewalWindow: RENEWAL_WINDOW_SECONDS,
    maxFee: MAX_FEE_SATS,
    batchCosignerPubKey: hex.decode(executorInfo.batchCosignerPubkey),
    operatorPubKey: hex.decode(executorInfo.operatorPubkey),
  }),
);

/** 8. Log user public key, operator public key, executor batch cosigner public key, exit timelock, renewal window, max fee, tweaked public key, script public key, and address */
console.log({
  userPubkey: hex.encode(userPubkey),
  operatorPubkey: hex.encode(operatorPubkey),
  batchCosignerPubkey: executorInfo.batchCosignerPubkey,
  exitTimelock,
  renewalWindow: RENEWAL_WINDOW_SECONDS,
  maxFee: MAX_FEE_SATS,
  tweakedPubKey: hex.encode(renewalTapTree.tweakedPublicKey),
  scriptPubKey: hex.encode(renewalTapTree.pkScript),
  address: renewalTapTree
    .address(networks.mutinynet.hrp, operatorPubkey)
    .encode(),
});
