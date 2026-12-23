import {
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
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;
/**
 * The testnet demos share this public seed phrase, so its wallet holds
 * assets that other people test with. The demo burns only the assets that
 * the issue demo creates, which it finds by their tickers.
 */
const ISSUED_TICKERS = ["TA", "ctrl-TA"];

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

/** 5. Get asset manager */
const manager = wallet.assetManager;

/** 6. Fetch asset balances */
const assets = await wallet.getBalance().then((balance) => balance.assets);

/** 7. Keep only the assets the issue demo creates */
const tickers = await Promise.all(
  assets.map(({ assetId }) =>
    manager
      .getAssetDetails(assetId)
      .then((details) => details.metadata?.ticker),
  ),
);
const toBurn = assets.filter((_, index) =>
  ISSUED_TICKERS.includes(tickers[index] ?? ""),
);

if (!toBurn.length) {
  throw new Error(
    "Could not find any assets to burn. Run the issue demo first.",
    { cause: await wallet.getAddress() },
  );
}

/** 8. Burn assets */
const burnResults: Array<{
  assetId: string;
  amount: bigint;
  burnTxid: string;
}> = [];

for (const asset of toBurn) {
  const burnTxid = await manager.burn(asset);

  console.log(
    `Burned ${asset.amount} units of ${asset.assetId}: ${EXPLORER_URL}/tx/${burnTxid}`,
  );

  burnResults.push({
    ...asset,
    burnTxid,
  });

  // Wait 500ms between burns
  if (asset !== toBurn[toBurn.length - 1]) {
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** 9. Print summary */
console.log(burnResults.flat());

/** 10. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();

console.log("Closing database...");
closeDB();
