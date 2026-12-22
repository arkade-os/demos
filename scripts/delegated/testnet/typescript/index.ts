import {
  ExecutorContractHandler,
  MnemonicIdentity,
  networks,
  RestArkProvider,
  RestExecutorProvider,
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
const operator = new RestArkProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Express the operator's unilateral exit delay as a BIP 68 sequence */
const operatorExitDelay = Number(operatorInfo.unilateralExitDelay);
const exitDelay =
  operatorExitDelay < 512
    ? operatorExitDelay /** blocks */
    : (1 << 22) | (operatorExitDelay >> 9); /** seconds, in units of 512 */

/** 5. Connect to executor */
const executor = new RestExecutorProvider(EXECUTOR_URL);
const executorInfo = await executor.getInfo();

/** 6. Construct the executor's delegated tapscript
 *
 * The same contract `registerRenewal` gives a wallet with these params. The
 * owner and the operator spend it through `collabSpend`, the owner exits alone
 * after the exit delay, and the executor renews it through `renew`.
 */
const delegatedTapscript = ExecutorContractHandler.createScript(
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
const operatorPubkey = delegatedTapscript.options.serverPubKey;

/** 7. Log user public key, operator public key, executor batch cosigner public key, exit delay, tweaked public key, script public key, and address */
console.log({
  userPubkey: hex.encode(userPubkey),
  operatorPubkey: hex.encode(operatorPubkey),
  batchCosignerPubkey: executorInfo.batchCosignerPubkey,
  exitDelay,
  renewalWindow: RENEWAL_WINDOW_SECONDS,
  maxFee: MAX_FEE_SATS,
  tweakedPubKey: hex.encode(delegatedTapscript.tweakedPublicKey),
  scriptPubKey: hex.encode(delegatedTapscript.pkScript),
  address: delegatedTapscript
    .address(networks.mutinynet.hrp, operatorPubkey)
    .encode(),
});
