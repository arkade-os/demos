import {
  DefaultVtxo,
  MnemonicIdentity,
  networks,
  type RelativeTimelock,
  RestOperatorProvider,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;

/** 1. Create user identity */
const userIdentity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Extract user x-only public key */
const userPubkey = await userIdentity.xOnlyPublicKey();

/** 3. Connect to operator */
const operator = new RestOperatorProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Extract deprecated operator x-only public keys */
const deprecatedOperatorPubkeys = operatorInfo.deprecatedSigners.map(
  ({ pubkey }) => hex.decode(pubkey).slice(1),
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

/** 6. Construct default + boarding taptrees for each deprecated signer */
const deprecatedTapTrees = deprecatedOperatorPubkeys.map((operatorPubkey) => {
  const paymentTapTree = new DefaultVtxo.Script({
    pubKey: userPubkey,
    serverPubKey: operatorPubkey,
    csvTimelock: unilateralExitTimelock,
  });
  const boardingTapTree = new DefaultVtxo.Script({
    pubKey: userPubkey,
    serverPubKey: operatorPubkey,
    csvTimelock: boardingExitTimelock,
  });
  return {
    operatorPubkey,
    paymentTapTree,
    boardingTapTree,
  } as const;
});

/** 7. Log user public key, operator public key, exit timelock, tweaked public key, script public key, and address for each deprecated taptree */
console.log(
  deprecatedTapTrees.flatMap(
    ({ operatorPubkey, paymentTapTree, boardingTapTree }) => [
      {
        userPubkey: hex.encode(userPubkey),
        operatorPubkey: hex.encode(operatorPubkey),
        exitTimelock: unilateralExitTimelock,
        tweakedPubKey: hex.encode(paymentTapTree.tweakedPublicKey),
        scriptPubKey: hex.encode(paymentTapTree.pkScript),
        address: paymentTapTree
          .address(networks.mutinynet.hrp, operatorPubkey)
          .encode(),
      },
      {
        userPubkey: hex.encode(userPubkey),
        operatorPubkey: hex.encode(operatorPubkey),
        exitTimelock: boardingExitTimelock,
        tweakedPubKey: hex.encode(boardingTapTree.tweakedPublicKey),
        scriptPubKey: hex.encode(boardingTapTree.pkScript),
        address: boardingTapTree.onchainAddress(networks.mutinynet),
      },
    ],
  ),
);
