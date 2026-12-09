import {
  Arkade,
  arkade,
  canSpendOffchain,
  MnemonicIdentity,
} from "@arkade-os/sdk";

/** Virtual transaction inputs use Bitcoin's final sequence unless the spend sets a locktime. */
const FINAL_SEQUENCE = 0xffffffffn;

/**
 * The locktime of the second path, which can be any past Unix time. It can't be a block height:
 * this operator refuses every path of a contract that has a block-height timelock.
 */
const PAST_TIME = 1_700_000_000n;

/**
 * A covenant, `requireInputSequence`, that only lets the user move funds when input 0 carries the
 * required nSequence value.
 */
const program = {
  version: 1,
  /** Typed constructor params: every `$name` below must be declared here */
  params: [
    { name: "userPubkey", type: "pubkey" },
    /** A reserved name: `ark.contract` binds it to the operator's key. */
    { name: "operatorKey", type: "pubkey" },
    { name: "sequence", type: "int" },
    /** A reserved name: `ark.contract` binds it to the operator's exit delay. */
    { name: "OPERATOR_EXIT_DELAY", type: "int" },
  ],
  functions: {
    requireInputSequence: {
      /** The user and the operator sign, with the operator's key tweaked by the Arkade Script. */
      tapscript: { signers: ["$userPubkey", "$operatorKey"] },
      /** Covenant clause the operator runs on every spend, before it cosigns. */
      arkadeScript: {
        asm: [0, "INSPECTINPUTSEQUENCE", "$sequence", "EQUAL"],
      },
    },
    /**
     * The same covenant in a second function, with an absolute timelock, so step 5 can show a
     * refused spend. Its spends set a locktime, so their inputs don't carry the final sequence.
     */
    requireInputSequenceWithLocktime: {
      tapscript: { signers: ["$userPubkey", "$operatorKey"], cltv: PAST_TIME },
      arkadeScript: {
        asm: [0, "INSPECTINPUTSEQUENCE", "$sequence", "EQUAL"],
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
} as const satisfies arkade.Program;

const SEED_PHRASE =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;

/** 1. Create user identity */
const identity = MnemonicIdentity.fromMnemonic(SEED_PHRASE, {
  isMainnet: false,
});

/** 2. Connect to the operator. It runs each covenant before it cosigns. */
const ark = await Arkade.connect({
  service: { operatorUrl: OPERATOR_URL },
  identity,
});

/** 3. Instantiate the contract, binding the program's params to concrete values. */
const contract = ark.contract(program, {
  userPubkey: await identity.xOnlyPublicKey(),
  sequence: FINAL_SEQUENCE,
});

/** 4. Find a coin without assets that can be spent offchain. */
const now = { timestamp: new Date() };
const coin = (await contract.getUtxos()).find(
  (candidate) => canSpendOffchain(candidate, now) && !candidate.assets?.length,
);

if (!coin) {
  throw new Error(`Send at least 330 sats to ${contract.address}`);
}

/**
 * 5. Try to spend the coin through the path with a locktime. Input 0 no longer carries the required
 * sequence, so the operator refuses the spend, and its error says where the script failed. The
 * same coin passes in step 6 through the path without a locktime.
 */
await contract.functions
  .requireInputSequenceWithLocktime()
  .from(coin)
  .to(contract.pkScript, BigInt(coin.value))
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

/** 6. Spend the coin back to the contract, so the demo can run again. */
const { txid } = await contract.functions
  .requireInputSequence()
  .from(coin)
  .to(contract.pkScript, BigInt(coin.value))
  .send();
console.log(`Input 0 carried the required sequence: ${EXPLORER_URL}/tx/${txid}`);
