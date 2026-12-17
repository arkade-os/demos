import { DefaultVtxo, RestIndexerProvider } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const DEFAULT_TAPSCRIPT =
  "01c0442055355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116ad20301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127aac01c02803040040b2752055355ca83c973f1d97ce0e3843c85d78905af16b4dc531bc488e57212d230116ac" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;

/** 1. Connect to indexer */
const indexer = new RestIndexerProvider(OPERATOR_URL);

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
