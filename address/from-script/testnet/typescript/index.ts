import { DefaultVtxo, RestOperatorProvider, networks } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const ENCODED_TAP_TREE =
  "01c0442055355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116ad20301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127aac01c02803040040b2752055355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116ac" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;

/** 1. Decode the taptree */
const defaultTapTree = DefaultVtxo.Script.decode(
  hex.decode(ENCODED_TAP_TREE),
);

/** 2. Fetch operator public key */
const { signerPubkey } = await new RestOperatorProvider(OPERATOR_URL).getInfo();
const operatorPubkey = hex.decode(signerPubkey).slice(1);

/** 3. Encode as address */
const address = defaultTapTree.address(
  networks.mutinynet.hrp,
  operatorPubkey,
);

/** 4. Log address information */
console.log({
  hrp: address.hrp,
  version: address.version,
  operatorPubkey: hex.encode(address.serverPubKey),
  scriptPubkey: hex.encode(address.pkScript),
  subdustScriptPubkey: hex.encode(address.subdustPkScript),
  taprootOutputKey: hex.encode(address.vtxoTaprootKey),
});
