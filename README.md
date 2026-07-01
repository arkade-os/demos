# Arkade SDK Demos

A collection of tiny, self-contained demos for the [Arkade TypeScript
SDK](https://github.com/arkade-os/ts-sdk) (`@arkade-os/sdk`), on both
production (mainnet) and testing (mutinynet) networks. Each demo is an
annotated `index.ts` that does one thing and logs the result — copy any
of them as a starting point.

They also allow us to:

1. Track breaking changes as the SDK is updated
2. Identify missing or poorly-supported features
3. Test code examples used on the [Arkade docs](https://docs.arkadeos.com)

## Run a demo

Every demo (except those in `old/`) lives at
`<category>/<demo>/<network>/typescript/`. Pick one, then:

```bash
cd identity/mnemonic/testnet/typescript
pnpm install
pnpm dev
```

Requirements: **Node 22.18+** (runs `.ts` directly) and **pnpm**. Most
demos have both `mainnet/` and `testnet/` variants — start with
`testnet`.

## What's inside

| Category        | Shows how to…                                                              |
| --------------- | -------------------------------------------------------------------------- |
| `address`       | decode an Arkade address, or build one from a script                       |
| `identity`      | build an identity from a mnemonic, seed, hex key, npub/nsec, descriptor    |
| `wallet`        | read address, balance, outputs; consolidate; get notified of incoming funds |
| `settlement`    | delegate renewal to an executor; recover subdust                           |
| `scripts`       | construct scripts: payment, boarding, escrow, multisig, timelock, HTLC     |
| `covenants`     | restrict how coins are spent: exact amounts, input checks, payment holds *(testnet only)* |
| `indexer`       | query the indexer for outputs, virtual txs, vtxo chains, asset details     |
| `asset-manager` | issue, burn, and inspect Arkade Assets                                     |
| `arkade-cash`   | create and claim ArkadeCash notes *(testnet only)*                         |
| `lnurl`         | register and pay a Lightning address *(testnet only)*                      |
| `exit`          | prepare and process an exit package *(testnet only)*                       |
| `advanced`      | pre-sign transactions                                                      |
| `old/`          | legacy lower-level demos (TS + some Rust/Go), kept for reference           |

## Learn more

- Docs: https://docs.arkadeos.com
- SDK: https://github.com/arkade-os/ts-sdk
