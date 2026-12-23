import {
  Arkade,
  arkade,
  canSpendOffchain,
  MnemonicIdentity,
} from "@arkade-os/sdk";

type Program = arkade.Program;
const DUST = 330n;

const OUTPUT_AMOUNT = 1_000n;

/**
 * A basic covenant contract program, `payExactAmount`, that only lets the user move funds
 * when output 0 pays exactly OUTPUT_AMOUNT.
 */
const program = {
  version: 1,
  /** Typed constructor params: every `$name` below must be declared here */
  params: [
    { name: "userPubkey", type: "pubkey" },
    { name: "outputAmount", type: "int" },
    /** Reserved names: `ark.contract` binds them to the operator's key and exit delay. */
    { name: "operatorKey", type: "pubkey" },
    { name: "OPERATOR_EXIT_DELAY", type: "int" },
  ],
  functions: {
    payExactAmount: {
      /**
       * Tapscript-level signers: the user and the operator. The SDK compiles this function's path
       * with the operator's key tweaked by the hash of its Arkade Script, so the operator cosigns
       * only if the script passes.
       */
      tapscript: { signers: ["$userPubkey", "$operatorKey"] },
      /** Covenant clause the operator runs on every spend, before it cosigns. */
      arkadeScript: {
        asm: [0, "INSPECTOUTPUTVALUE", "$outputAmount", "EQUAL"],
      },
    },
    /**
     * The exit path: if the operator is unavailable, the user alone can claim the coin onchain
     * after the exit delay. See https://docs.arkadeos.com/vaults/exit.
     */
    unilateral: {
      tapscript: {
        signers: ["$userPubkey"],
        csv: { type: "sequence", value: "$OPERATOR_EXIT_DELAY" },
      },
    },
  },
} as const satisfies Program;

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

/** 1. Create user identity */
const identity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Connect to the operator, which also runs the contract's Arkade Script. */
const ark = await Arkade.connect({
  service: { operatorUrl: OPERATOR_URL },
  identity,
});

/** 3. Instantiate the contract, binding the program's params to concrete values. */
const contract = ark.contract(program, {
  userPubkey: await identity.xOnlyPublicKey(),
  outputAmount: OUTPUT_AMOUNT,
});

/**
 * 4. Fetch every coin at the contract address that can still be spent offchain. An expired or
 * swept coin has to be renewed instead, and one in the spend would make the operator reject it.
 * Anyone can send an asset coin here too; this spend routes no assets, so it leaves those out.
 */
const now = { timestamp: new Date() };
const coins = (await contract.getUtxos()).filter(
  (coin) => canSpendOffchain(coin, now) && !coin.assets?.length,
);
const balance = coins.reduce((total, coin) => total + BigInt(coin.value), 0n);
const change = balance - OUTPUT_AMOUNT;

if (change < 0n) {
  /**
   * A top-up of a small shortfall would be a coin below dust. The top-up also has to leave change
   * of at least DUST, so it needs the shortfall plus DUST.
   */
  const topUp = -change < DUST ? DUST - change : -change;
  throw new Error(`Fund ${contract.address} with at least ${topUp} more sats`);
}

/**
 * Change below dust could only go to an OP_RETURN output, and this contract could never spend
 * that coin. Stop here, before those sats get stuck. A top-up below DUST would get stuck too, so
 * the message asks for DUST rather than the shortfall.
 */
if (change > 0n && change < DUST) {
  throw new Error(
    `Change of ${change} sats is below dust: fund ${contract.address} with at least ${DUST} more sats`,
  );
}

/**
 * 5. Try to pay less than OUTPUT_AMOUNT at output 0. The operator runs the covenant and refuses the
 * spend, and its error names the opcode that failed. The same coins pass in step 6.
 */
await contract.functions
  .payExactAmount()
  .from(coins)
  .to(contract.pkScript, OUTPUT_AMOUNT - DUST)
  .change(contract.pkScript)
  .send()
  .then(
    () => {
      throw new Error("The covenant did not refuse this spend");
    },
    (error) => {
      if (!error.message.includes("failed to execute arkade script")) throw error;
      console.log(`Refused, as expected: ${error.message}`);
    },
  );

/**
 * 6. Spend all coins in one transaction through `payExactAmount`. Every coin's covenant checks
 * the same output 0, so the coins pay OUTPUT_AMOUNT once between them, and any surplus goes
 * back to the contract. The SDK signs for the user, and the operator runs the covenant and
 * cosigns.
 */
const { txid } = await contract.functions
  .payExactAmount()
  .from(coins)
  .to(contract.pkScript, OUTPUT_AMOUNT)
  .change(contract.pkScript)
  .send();
console.log(`Spent ${coins.length} contract coin(s): ${EXPLORER_URL}/tx/${txid}`);
