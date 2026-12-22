import {
  MnemonicIdentity,
  RestArkProvider,
  RestExecutorProvider,
  Wallet,
} from "@arkade-os/sdk";
import {
  SQLiteContractRepository,
  SQLiteWalletRepository,
  type SQLExecutor,
} from "@arkade-os/sdk/repositories/sqlite";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/** Seconds before a batch expires that the executor renews an output */
const RENEWAL_WINDOW_SECONDS = 30 * 60;
/** The most one renewal may take from an output, in sats */
const MAX_FEE_SATS = 1_000;

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;

/** 1. Initialize SQLite database */
console.log("Initalizing SQLite database...");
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

/** 2. Create wallet */
console.log("Creating wallet...");
const wallet = await Wallet.create({
  identity: MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
    isMainnet: false,
  }),
  arkProvider: new RestArkProvider(OPERATOR_URL),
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

/** 3. Register boarding and renewal with the executor
 *
 * Call both at every startup. They are idempotent, and the executor drops a
 * registration that never receives a coin. Both throw when the renewal window
 * is under 180 seconds or not shorter than a batch's lifetime.
 */
const executor = await wallet.getExecutorManager();

if (!executor) {
  throw new Error("Could not initialize executor manager");
}

const { version } = await executor.getInfo();
console.log(`Executor ${EXECUTOR_URL} runs ${version}`);

const params = {
  renewalWindow: RENEWAL_WINDOW_SECONDS,
  maxFee: MAX_FEE_SATS,
} as const;

console.log("Registering boarding...");
const boarding = await executor.registerBoarding(params);
console.log("Registering renewal...");
const renewal = await executor.registerRenewal(params);

/** 4. Show the delegated addresses
 *
 * The executor renews every output paid to the renewal address and boards
 * every deposit to the boarding address. `getAddress()` now returns the
 * renewal address, so read it each time you show it rather than storing it.
 */
console.log(`Pay here to have the executor renew: ${renewal.address}`);
console.log(`Deposit onchain here to have it board: ${boarding.address}`);

/** 5. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();

console.log("Closing database...");
closeDB();
