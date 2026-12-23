import { ArkAddress } from "@arkade-os/sdk";
import { hex } from "@scure/base";

const ADDRESS =
  "tark1qqcpq7yq3e8hhsx6ml3fud93m7827qggaurtzu3zwsr4a0qs0gf85rkyqxh7ks24lwa7muqep3d62w4vwmxv9c4xdlpucq5mlpcvfnf6xptycd" as const;

/** 1. Parse as Arkade address */
const address = ArkAddress.decode(ADDRESS);

/** 2. Log address information, including:
 * - Human-readable prefix (tark)
 * - Version (0)
 * - Operator public key (x-only)
 * - Script public key (Taproot output key prepended by OP_1)
 * - Subdust script public key (Taproot output key prepended by OP_RETURN)
 * - Taproot output key a.k.a. tweaked public key
 */
console.log({
  hrp: address.hrp,
  version: address.version,
  operatorPubkey: hex.encode(address.serverPubKey),
  scriptPubkey: hex.encode(address.pkScript),
  subdustScriptPubkey: hex.encode(address.subdustPkScript),
  taprootOutputKey: hex.encode(address.vtxoTaprootKey),
});
