// NB: broken with current mainnet subdust implementation, try testnet equivalent

import {
  MnemonicIdentity,
  RestExecutorProvider,
  RestOperatorProvider,
  SettlementEventType,
  Wallet,
} from "@arkade-os/sdk";
import {
  type SQLExecutor,
  SQLiteContractRepository,
  SQLiteWalletRepository,
} from "@arkade-os/sdk/repositories/sqlite";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const EXECUTOR_URL = "https://executor.arkade.sh" as const;
const EXPLORER_URL = "https://arkade.space" as const;

/** 1. Initialize SQLite database */
const initDB = (dbPath: string) => {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  const sqlExecutor = {
    run: async (sql, params) => {
      db.prepare(sql).run(...((params ?? []) as SQLInputValue[]));
    },
    get: async <T>(sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...((params ?? []) as SQLInputValue[])) as
        | T
        | undefined,
    all: async <T>(sql: string, params?: unknown[]) =>
      db.prepare(sql).all(...((params ?? []) as SQLInputValue[])) as T[],
  } as const satisfies SQLExecutor;
  const closeDB = () => db.close();
  return { sqlExecutor, closeDB };
};
const { sqlExecutor, closeDB } = initDB("wallet.sqlite");

/** 2. Create identity */
const identity = MnemonicIdentity.fromMnemonic(SEED_PHRASE);

/** 3. Create wallet */
const wallet = await Wallet.create({
  identity,
  operatorProvider: new RestOperatorProvider(),
  executorProvider: new RestExecutorProvider(EXECUTOR_URL),
  /**
   * Explicitly disable settlement
   * Recommended to leave undefined for production
   */
  settlementConfig: false,
  /**
   * Explicitly disable address rotation
   * Recommended to use 'hd' for production
   */
  walletMode: "static",
  /**
   * Explicitly use SQLite storage
   * Defaults to IndexedDB if undefined
   */
  storage: {
    walletRepository: new SQLiteWalletRepository(sqlExecutor),
    contractRepository: new SQLiteContractRepository(sqlExecutor),
  },
});

/** 4. Register renewal with the executor
 *
 * Call it at every startup: it is idempotent. The wallet's address is then the
 * delegated contract, whose outputs and assets the executor renews.
 */
const executor = await wallet.getExecutorManager();

if (!executor) {
  throw new Error("Could not initialize executor manager");
}

await executor.registerRenewal({
  /** Seconds before a batch expires that the executor renews an output */
  renewalWindow: 30 * 60,
  /** The most one renewal may take from an output, in sats */
  maxFee: 1_000,
});

/** 5. Fetch available balance */
const { available, assets } = await wallet.getBalance();

/**
 * 6. Create 2 subdust outputs
 * The mainnet operator refuses outputs below its dust amount, so this step
 * fails on mainnet; the testnet version runs the whole flow
 */
const required =
  wallet.dustAmount * 2n + (assets.length ? wallet.dustAmount : 0n);
const subdustAmount = Number(wallet.dustAmount) / 2;

if (available < required) {
  throw new Error(`Wallet balance must exceed ${required}`, {
    cause: await wallet.getAddress(),
  });
}

const subdustTxid1 = await wallet.send({
  address: await wallet.getAddress(),
  amount: subdustAmount,
});

console.log(
  `Created subdust output of ${subdustAmount}: ${EXPLORER_URL}/tx/${subdustTxid1}`,
);

// Wait 500ms
await new Promise((resolve) => setTimeout(resolve, 500));

const subdustTxid2 = await wallet.send({
  address: await wallet.getAddress(),
  amount: subdustAmount,
});

console.log(
  `Created subdust output of ${subdustAmount}: ${EXPLORER_URL}/tx/${subdustTxid2}`,
);

// Wait another 500ms
await new Promise((resolve) => setTimeout(resolve, 500));

/** 6. Settle into single output */
const manager = await wallet.getVtxoManager();

const settlementTxid = await manager.recoverVtxos((event) => {
  console.log(event.type);
  if (event.type !== SettlementEventType.BatchFinalized) return;
});

console.log(
  `Settlement complete: ${EXPLORER_URL}/commitment-tx/${settlementTxid}`,
);

/** 7. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();

console.log("Closing database...");
closeDB();
