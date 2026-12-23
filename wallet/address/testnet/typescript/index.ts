import {
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  RestExecutorProvider,
  RestOperatorProvider,
  Wallet,
} from "@arkade-os/sdk";

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXECUTOR_URL = "https://executor.mutinynet.arkade.sh" as const;

/** 1. Create identity */
const identity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Create wallet */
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
   * Explicitly use in-memory storage
   * Defaults to IndexedDB if undefined
   */
  storage: {
    walletRepository: new InMemoryWalletRepository(),
    contractRepository: new InMemoryContractRepository(),
  },
});

/** 3. Register renewal with the executor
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

/** 4. Log wallet addresses (delegated + boarding) */
console.log({
  arkadeAddress: await wallet.getAddress(),
  boardingAddress: await wallet.getBoardingAddress(),
});

/** 5. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();
