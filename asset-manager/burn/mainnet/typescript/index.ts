import {
  MnemonicIdentity,
  RestArkProvider,
  RestExecutorProvider,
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
const IGNORE_ASSETS = [
  "42a8ca80bbb75e9703f5374a9c60d79cea781916069e714a37a888f8a2fd49280000",
  "f3d43225e69b4037a4970b9e729f716aac3cb3cf771fd9ada628904fadafec490000",
];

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
  arkProvider: new RestArkProvider(),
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
 * Idempotent, so call it at every startup. The wallet's address is then the
 * delegated contract, whose outputs the executor renews. If registration
 * fails, the wallet renews its outputs itself.
 */
const executor = await wallet.getExecutorManager();
await executor
  ?.registerRenewal({
    /** Seconds before a batch expires that the executor renews an output */
    renewalWindow: 30 * 60,
    /** The most one renewal may take from an output, in sats */
    maxFee: 1_000,
  })
  .catch((error: unknown) =>
    console.warn("Renewal registration failed:", error),
  );

/** 5. Fetch asset balances */
const assets = await wallet.getBalance().then((balance) => balance.assets);

/** 6. Filter assets to burn */
const toBurn = assets.filter(({ assetId }) => !IGNORE_ASSETS.includes(assetId));

if (!toBurn.length) {
  throw new Error("Could not find any assets to burn", {
    cause: await wallet.getAddress(),
  });
}

/** 7. Get asset manager */
const manager = wallet.assetManager;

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
