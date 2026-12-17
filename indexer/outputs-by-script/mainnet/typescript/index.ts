import { DefaultVtxo, RestIndexerProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const DEFAULT_TAPSCRIPT =
  "01c04420cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115ad208202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779cac01c028039e0440b27520cc8a4bc64d897bddc5fbc2f670f7a8ba0b386779106cf1223c6fc5d7cd6fc115ac" as const;

/** 1. Connect to indexer */
const indexer = new RestIndexerProvider();

/** 2. Decode script pubkey from tapscript */
const defaultTapscript = DefaultVtxo.Script.decode(
  hex.decode(DEFAULT_TAPSCRIPT),
);
const scriptPubkey = hex.encode(defaultTapscript.pkScript);

/** 3. Fetch spendable outputs */
const { vtxos: outputs } = await indexer.getVtxos({
  /** Fetch for the script pubkey */
  scripts: [scriptPubkey],
  /** Only include spendable outputs */
  spendableOnly: true,
});

/** 4. Log spendable outputs (map to basic details) */
console.log(
  outputs.map(({ txid, vout, value, isPreconfirmed }) => ({
    txid,
    vout,
    value,
    isPreconfirmed,
  })),
);
