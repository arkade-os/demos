import {
  DefaultVtxo,
  ExecutorContractHandler,
  MnemonicIdentity,
  networks,
  type RelativeTimelock,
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

/** 2. Extract user compressed and x-only public keys */
const userCompressedPubkey = await userIdentity.compressedPublicKey();
const userPubkey = userCompressedPubkey.slice(1);

/** 3. Connect to operator */
const operator = new RestArkProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Extract deprecated operator compressed public keys */
const deprecatedOperatorPubkeys = operatorInfo.deprecatedSigners.map(
  ({ pubkey }) => hex.decode(pubkey),
);

/** 5. Extract operator unilateral + boarding exit timelocks */
const unilateralExitTimelock = {
  value: BigInt(operatorInfo.unilateralExitDelay),
  type: "seconds",
} as const satisfies RelativeTimelock;

const boardingExitTimelock = {
  value: BigInt(operatorInfo.boardingExitDelay),
  type: "seconds",
} as const satisfies RelativeTimelock;

/** 6. Express the unilateral exit delay as a BIP 68 sequence */
const operatorExitDelay = Number(operatorInfo.unilateralExitDelay);
const exitDelay =
  operatorExitDelay < 512
    ? operatorExitDelay /** blocks */
    : (1 << 22) | (operatorExitDelay >> 9); /** seconds, in units of 512 */

/** 7. Connect to executor */
const executor = new RestExecutorProvider(EXECUTOR_URL);
const executorInfo = await executor.getInfo();

/** 8. Construct default, delegated and boarding tapscripts for each deprecated signer */
const deprecatedTapscripts = deprecatedOperatorPubkeys.map((signerPubkey) => {
  const operatorPubkey = signerPubkey.slice(1);
  const paymentTapscript = new DefaultVtxo.Script({
    pubKey: userPubkey,
    serverPubKey: operatorPubkey,
    csvTimelock: unilateralExitTimelock,
  });
  /**
   * The executor's delegated contract, as a wallet registered it under this
   * signer. It uses the executor's current batch cosigner key, so it finds no
   * outputs registered before the executor rotated that key.
   */
  const delegatedTapscript = ExecutorContractHandler.createScript(
    ExecutorContractHandler.serializeParams({
      template: "renewal",
      owner: userCompressedPubkey,
      exitDelay,
      renewalWindow: RENEWAL_WINDOW_SECONDS,
      maxFee: MAX_FEE_SATS,
      batchCosignerPubKey: hex.decode(executorInfo.batchCosignerPubkey),
      operatorPubKey: signerPubkey,
    }),
  );
  const boardingTapscript = new DefaultVtxo.Script({
    pubKey: userPubkey,
    serverPubKey: operatorPubkey,
    csvTimelock: boardingExitTimelock,
  });
  return {
    operatorPubkey,
    paymentTapscript,
    delegatedTapscript,
    boardingTapscript,
  } as const;
});

/** 9. Log user public key, operator public key, executor batch cosigner public key (if applicable), exit timelock, tweaked public key, script public key, and address for each deprecated tapscript */
console.log(
  deprecatedTapscripts.flatMap(
    ({
      operatorPubkey,
      paymentTapscript,
      delegatedTapscript,
      boardingTapscript,
    }) => [
      {
        userPubkey: hex.encode(userPubkey),
        operatorPubkey: hex.encode(operatorPubkey),
        exitTimelock: unilateralExitTimelock,
        tweakedPubKey: hex.encode(paymentTapscript.tweakedPublicKey),
        scriptPubKey: hex.encode(paymentTapscript.pkScript),
        address: paymentTapscript
          .address(networks.mutinynet.hrp, operatorPubkey)
          .encode(),
      },
      {
        userPubkey: hex.encode(userPubkey),
        operatorPubkey: hex.encode(operatorPubkey),
        batchCosignerPubkey: executorInfo.batchCosignerPubkey,
        exitTimelock: unilateralExitTimelock,
        tweakedPubKey: hex.encode(delegatedTapscript.tweakedPublicKey),
        scriptPubKey: hex.encode(delegatedTapscript.pkScript),
        address: delegatedTapscript
          .address(networks.mutinynet.hrp, operatorPubkey)
          .encode(),
      },
      {
        userPubkey: hex.encode(userPubkey),
        operatorPubkey: hex.encode(operatorPubkey),
        exitTimelock: boardingExitTimelock,
        tweakedPubKey: hex.encode(boardingTapscript.tweakedPublicKey),
        scriptPubKey: hex.encode(boardingTapscript.pkScript),
        address: boardingTapscript.onchainAddress(networks.mutinynet),
      },
    ],
  ),
);
