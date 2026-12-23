import {
  type ExtendedVirtualCoin,
  MnemonicIdentity,
  RestExecutorProvider,
  RestOperatorProvider,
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
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;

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
const identity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 3. Create wallet */
const wallet = await Wallet.create({
  identity,
  operatorProvider: new RestOperatorProvider(OPERATOR_URL),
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

/**
 * 5. Pick an asset to watch. The testnet demos share this public seed
 * phrase, so the assets in its wallet change as people test. The demo
 * watches the first asset the wallet holds.
 */
const ASSET_ID = await wallet
  .getBalance()
  .then((balance) => balance.assets[0]?.assetId);

if (!ASSET_ID) {
  throw new Error("The wallet holds no assets to watch", {
    cause: await wallet.getAddress(),
  });
}

/** 6. Get initial output set */
const outputs = await wallet.getVtxos({
  /** Include recoverable (non-spendable) outputs */
  withRecoverable: true,
});

/** 7. Flat map into asset 'bundles' (multiple assets can live on the same output) */
const extractAssetBundles = (outputs: ExtendedVirtualCoin[]) =>
  outputs.flatMap(({ txid, vout, isPreconfirmed, isSwept, isSpent, assets }) =>
    (assets || [])
      /** Filter only matching assets */
      .filter((asset) => asset.assetId === ASSET_ID)
      .map((asset) => ({
        txid,
        vout,
        isPreconfirmed,
        isSwept,
        isSpent,
        ...asset,
      })),
  );

console.log("Initial asset bundles:", extractAssetBundles(outputs));

/** 8. Subscribe for incoming funds */
const stopNotifying = await wallet.notifyIncomingFunds(async (event) => {
  /** Ignore boarding inputs */
  if (event.type === "utxo") return;
  const { spentVtxos, newVtxos } = event;
  /** Filter both spent + new outputs into bundles */
  if (spentVtxos.length) {
    console.log("Spent bundles:", extractAssetBundles(spentVtxos));
  }
  if (newVtxos.length) {
    console.log("New bundles:", extractAssetBundles(newVtxos));
  }
});

console.log("Listening for incoming deposits...");
console.log("Filtering for asset ID:", ASSET_ID);
console.log("Deposit address:", await wallet.getAddress());
console.log("(press Enter to close)");

/** 9. Graceful shutdown */
if (process.stdin.isTTY) {
  process.stdin.resume();
  process.stdin.once("data", async () => {
    try {
      console.log("Stopping notifications...");
      stopNotifying();

      console.log("Disposing wallet...");
      await wallet.dispose();

      console.log("Closing database...");
      closeDB();

      process.exit(0);
    } catch (error) {
      console.error("Error during shutdown", error);
      process.exit(1);
    }
  });
}
