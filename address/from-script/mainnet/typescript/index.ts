import { DefaultVtxo, RestOperatorProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const DEFAULT_TAPSCRIPT =
  "01c04420cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115ad208202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779cac01c028039e0440b27520cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115ac" as const;

/** 1. Decode tapscript */
const defaultTapscript = DefaultVtxo.Script.decode(
  hex.decode(DEFAULT_TAPSCRIPT),
);

/** 2. Fetch operator public key */
const { signerPubkey } = await new RestOperatorProvider().getInfo();
const operatorPubkey = hex.decode(signerPubkey).slice(1);

/** 3. Encode as address */
const address = defaultTapscript.address(undefined, operatorPubkey);

/** 4. Log address information */
console.log({
  hrp: address.hrp,
  version: address.version,
  operatorPubkey: hex.encode(address.serverPubKey),
  scriptPubkey: hex.encode(address.pkScript),
  subdustScriptPubkey: hex.encode(address.subdustPkScript),
  taprootOutputKey: hex.encode(address.vtxoTaprootKey),
});
