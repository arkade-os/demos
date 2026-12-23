import {
  type DelegationOptions,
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

/** 2. Create wallet with an executor */
const wallet = await Wallet.create({
  identity,
  operatorProvider: new RestOperatorProvider(OPERATOR_URL),
  executorProvider: new RestExecutorProvider(EXECUTOR_URL),
  /**
   * Explicitly disable settlement
   * Recommended to leave undefined for production, so the wallet renews
   * any output the executor misses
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

/** 3. Get executor manager */
const executor = await wallet.getExecutorManager();

if (!executor) {
  throw new Error("Could not initialize executor manager");
}

/**
 * 4. Set delegation parameters
 * renewalWindow: how many seconds before a batch expires the executor renews an output
 * maxFee: the most a renewal may take from an output's value, in sats
 * renewalWindow must be at least 180 seconds and shorter than a batch's lifetime,
 * or both register calls throw
 */
const params = {
  renewalWindow: 30 * 60,
  maxFee: 1_000,
} as const satisfies DelegationOptions;

/**
 * 5. Register boarding and renewal
 * Both calls are idempotent, so apps make them at every startup
 */
await executor.registerBoarding(params);
await executor.registerRenewal(params);

/**
 * 6. Log delegated addresses (standard + boarding)
 * The executor renews what lands at the first and boards what lands at the second
 * getAddress() returns the renewal address only while renewal is registered,
 * so call it each time you show an address instead of storing one
 */
console.log({
  arkadeAddress: await wallet.getAddress(),
  boardingAddress: await wallet.getBoardingAddress(),
});

/** 7. Graceful shutdown */
console.log("Disposing wallet...");
await wallet.dispose();
