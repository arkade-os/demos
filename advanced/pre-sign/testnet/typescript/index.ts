import {
  buildOffchainTx,
  combineTapscriptSigs,
  CSVMultisigTapscript,
  ExecutorContractHandler,
  MnemonicIdentity,
  networks,
  RestArkProvider,
  RestExecutorProvider,
  RestIndexerProvider,
  Transaction,
} from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";

/** Seconds before a batch expires that the executor renews an output */
const RENEWAL_WINDOW_SECONDS = 30 * 60;
/** The most one renewal may take from an output, in sats */
const MAX_FEE_SATS = 1_000;

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const NETWORK = networks.mutinynet;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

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

/** 6. Extract operator checkpoint tapscript */
const checkpointTapscript = CSVMultisigTapscript.decode(
  hex.decode(operatorInfo.checkpointTapscript),
);

/** 7. Construct the executor's delegated contract
 *
 * The same contract `registerRenewal` gives a wallet with these params, so a
 * registered executor renews its outputs. The owner and the operator spend it
 * through `forfeit()`, the contract's `collabSpend` function.
 */
const contract = ExecutorContractHandler.createScript(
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
const operatorPubkey = contract.options.serverPubKey;

/** 8. Connect to indexer */
const indexer = new RestIndexerProvider(OPERATOR_URL);

/** 9. Fetch outputs (ignore assets) */
const outputs = await indexer
  .getVtxos({
    spendableOnly: true,
    scripts: [hex.encode(contract.pkScript)],
  })
  .then(({ vtxos }) => vtxos.filter((output) => !output.assets?.length));

/** 10. Calculate balance */
const balance = outputs.reduce(
  (total, output) => total + BigInt(output.value),
  0n,
);

if (balance < 330n) {
  throw new Error("No spendable balance", {
    cause: contract.address(NETWORK.hrp, operatorPubkey).encode(),
  });
}

/** 11. Construct first transaction (consolidation) */
const { arkTx: consolidationTx, checkpoints: consolidationCheckpoints } =
  buildOffchainTx(
    outputs.map(({ txid, vout, value }) => ({
      txid,
      vout,
      value,
      tapLeafScript: contract.forfeit(),
      tapTree: contract.encode(),
      operatorKeyTweaks: contract.operatorKeyTweaks,
    })),
    [
      {
        amount: balance,
        script: contract.pkScript,
      },
    ],
    checkpointTapscript,
  );

/** 12. Construct second transaction (split) */
const consolidationOutput = consolidationTx.getOutput(0)!;
const splitCount = Math.floor(Number(balance / 330n));
const { arkTx: splitTx, checkpoints: splitCheckpoints } = buildOffchainTx(
  [
    {
      txid: consolidationTx.id,
      vout: 0,
      value: Number(consolidationOutput.amount!),
      tapLeafScript: contract.forfeit(),
      tapTree: contract.encode(),
      operatorKeyTweaks: contract.operatorKeyTweaks,
    },
  ],
  [
    ...Array(splitCount - 1).fill({
      amount: 330n,
      script: contract.pkScript,
    }),
    {
      amount: balance - 330n * BigInt(splitCount - 1),
      script: contract.pkScript,
    },
  ],
  checkpointTapscript,
);

/** 13. Sign everything at once */
const signedConsolidationTx = await userIdentity.sign(consolidationTx);
const userSignedConsolidationCheckpoints = await Promise.all(
  consolidationCheckpoints.map((checkpoint) => userIdentity.sign(checkpoint)),
);
const signedSplitTx = await userIdentity.sign(splitTx);
const userSignedSplitCheckpoints = await Promise.all(
  splitCheckpoints.map((checkpoint) => userIdentity.sign(checkpoint)),
);

/**
 * 14. Submit first tx to server
 * Checkpoints go unsigned, with the user's signatures added at finalization:
 * arkd v0.9.22+ finalizes on submit when checkpoints arrive already signed,
 * and the explicit finalize below would then be rejected
 */
const { signedCheckpointTxs: serverSignedConsolidationCheckpoints } =
  await operator.submitTx(
    base64.encode(signedConsolidationTx.toPSBT()),
    consolidationCheckpoints.map((tx) => base64.encode(tx.toPSBT())),
  );

/** 15. Merge first checkpoint signatures */
const finalizedConsolidationCheckpoints =
  serverSignedConsolidationCheckpoints.map((checkpoint) => {
    const serverSignedCheckpoint = Transaction.fromPSBT(
      base64.decode(checkpoint),
    );
    const userSignedCheckpoint = userSignedConsolidationCheckpoints.find(
      (_checkpoint) => _checkpoint.id === serverSignedCheckpoint.id,
    )!;
    return combineTapscriptSigs(userSignedCheckpoint, serverSignedCheckpoint);
  });

/** 16. Finalize first tx with server */
await operator.finalizeTx(
  consolidationTx.id,
  finalizedConsolidationCheckpoints.map((checkpoint) =>
    base64.encode(checkpoint.toPSBT()),
  ),
);
console.log(
  `Finalized first transaction (consolidation): ${EXPLORER_URL}/tx/${consolidationTx.id}`,
);

/**
 * Give arkd a moment to register the output the second tx spends:
 * submitted straight away, it is sometimes refused as VTXO_NOT_FOUND
 */
await new Promise((resolve) => setTimeout(resolve, 1000));

/** 17. Submit second tx to server (checkpoints unsigned, as in step 14) */
const { signedCheckpointTxs: serverSignedSplitCheckpoints } =
  await operator.submitTx(
    base64.encode(signedSplitTx.toPSBT()),
    splitCheckpoints.map((tx) => base64.encode(tx.toPSBT())),
  );

/** 18. Merge second checkpoint signatures */
const finalizedSplitCheckpoints = serverSignedSplitCheckpoints.map(
  (checkpoint) => {
    const serverSignedCheckpoint = Transaction.fromPSBT(
      base64.decode(checkpoint),
    );
    const userSignedCheckpoint = userSignedSplitCheckpoints.find(
      (_checkpoint) => _checkpoint.id === serverSignedCheckpoint.id,
    )!;
    return combineTapscriptSigs(userSignedCheckpoint, serverSignedCheckpoint);
  },
);

/** 19. Finalize second tx with server */
await operator.finalizeTx(
  splitTx.id,
  finalizedSplitCheckpoints.map((checkpoint) =>
    base64.encode(checkpoint.toPSBT()),
  ),
);
console.log(
  `Finalized second transaction (split): ${EXPLORER_URL}/tx/${splitTx.id}`,
);
