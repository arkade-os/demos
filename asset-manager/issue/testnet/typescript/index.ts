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
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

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

/** 5. Get asset manager */
const manager = wallet.assetManager;

/** 6. Issue control asset */
const { arkTxId: controlIssueTxid, assetId: controlAssetId } =
  await manager.issue({
    amount: 1n,
    metadata: {
      name: "Test Asset (Control)",
      ticker: "ctrl-TA",
      decimals: 0,
      icon: "https://assets.docs.arkadeos.com/orange.png",
      customField: "This is a control asset with a custom field",
    },
  });

console.log(`Issued control asset: ${EXPLORER_URL}/tx/${controlIssueTxid}`);

/** 7. Issue asset with control asset */
const { arkTxId: issueTxid, assetId } = await manager.issue({
  amount: 100n /** 1, adjusted for 2 decimals */,
  controlAssetId,
  metadata: {
    name: "Test Asset",
    ticker: "TA",
    decimals: 2,
    icon: "https://assets.docs.arkadeos.com/purple.png",
    customField: "This is a controlled asset with a custom field",
  },
});

console.log(`Issued asset with control asset: ${EXPLORER_URL}/tx/${issueTxid}`);

/** 8. Reissue asset with control asset */
const reissueTxid = await manager.reissue({
  amount: 100n /** 1, adjusted for 2 decimals */,
  assetId,
});

console.log(`Reissued asset: ${EXPLORER_URL}/tx/${reissueTxid}`);

/** 9. Print summary */
console.log({
  controlAssetId,
  controlIssueTxid,
  assetId,
  issueTxid,
  reissueTxid,
});

/** 10. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();

console.log("Closing database...");
closeDB();
