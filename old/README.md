# Arkade SDK Demos

- [asset](https://github.com/arkade-os/demos/tree/master/old/asset): demonstrates how to burn, issue, reissue and send Arkade Assets, and check their balances.
- [escrow](https://github.com/arkade-os/demos/tree/master/old/escrow): demonstrates how to construct a simple Tapscript-based escrow contract for a two-player game, with an arbiter facilitating payouts.
- [op-return](https://github.com/arkade-os/demos/tree/master/old/escrow): demonstrates how to create OP_RETURN messages and subdust outputs, and how to read them from the indexer.
- [onchain-address](https://github.com/arkade-os/demos/tree/master/old/onchain-address): demonstrates how to construct standard P2TR onchain address from scratch using the `@scure` libraries.
- [boarding-address](https://github.com/arkade-os/demos/tree/master/old/boarding-address): demonstrates how to construct Arkade boarding addresses from scratch using the `@scure` libraries and `VtxoScript` helper.
- [arkade-address](https://github.com/arkade-os/demos/tree/master/old/arkade-address): demonstrates how to construct both default + legacy delegate addresses using the `@scure` libraries and lower-level Arkade SDK helpers.
- [legacy-delegate](https://github.com/arkade-os/demos/tree/master/old/legacy-delegate): demonstrates at a low-level how to submit a delegation intent to the legacy delegate service, consolidating funds into a single settled output
- [legacy-delegate-address](https://github.com/arkade-os/demos/tree/master/old/legacy-delegate-address): demonstrates how to construct the delegated address of the legacy delegate service, on mainnet and testnet. An executor replaces that service: see [delegated-renewal](https://github.com/arkade-os/demos/tree/master/settlement/delegated-renewal).
- [legacy-delegate-renewal](https://github.com/arkade-os/demos/tree/master/old/legacy-delegate-renewal): demonstrates how a testnet wallet delegated renewal to the legacy delegate service.
