import {
  DelegateVtxo,
  MnemonicIdentity,
  type RelativeTimelock,
  RestOperatorProvider,
  RestDelegateProvider,
  networks,
} from "@arkade-os/sdk";
import { hex } from "@scure/base";

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const DELEGATE_URL = "https://delegator.mutinynet.arkade.sh" as const;

/** 1. Create user identity */
const userIdentity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Extract user x-only public key */
const userPubkey = await userIdentity.xOnlyPublicKey();

/** 3. Connect to operator */
const operator = new RestOperatorProvider(OPERATOR_URL);
const operatorInfo = await operator.getInfo();

/** 4. Extract operator x-only public key */
const operatorPubkey = hex.decode(operatorInfo.signerPubkey).slice(1);

/** 5. Extract operator unilateral exit timelock */
const exitTimelock = {
  value: BigInt(operatorInfo.unilateralExitDelay),
  type: "seconds",
} as const satisfies RelativeTimelock;

/** 6. Connect to delegate */
const delegate = new RestDelegateProvider(DELEGATE_URL);
const delegateInfo = await delegate.getDelegateInfo();

/** 7. Extract delegate x-only public key */
const delegatePubkey = hex.decode(delegateInfo.pubkey).slice(1);

/** 8. Construct delegated tapscript */
const DELEGATED_SCRIPT_OPTIONS = {
  pubKey: userPubkey,
  serverPubKey: operatorPubkey,
  delegatePubKey: delegatePubkey,
  csvTimelock: exitTimelock,
} as const satisfies DelegateVtxo.Options;

const delegatedTapscript = new DelegateVtxo.Script(DELEGATED_SCRIPT_OPTIONS);

/** 7. Log user public key, operator public key, delegate pubkey, exit timelock, tweaked public key, script public key, and address */
console.log({
  userPubkey: hex.encode(userPubkey),
  operatorPubkey: hex.encode(operatorPubkey),
  delegatePubkey: hex.encode(delegatePubkey),
  exitTimelock,
  tweakedPubKey: hex.encode(delegatedTapscript.tweakedPublicKey),
  scriptPubKey: hex.encode(delegatedTapscript.pkScript),
  address: delegatedTapscript
    .address(networks.mutinynet.hrp, operatorPubkey)
    .encode(),
});
