import { RestOperatorProvider, SingleKey, Wallet } from "@arkade-os/sdk";
import {
  btcOn,
  createSwapClient,
  IndexedDbAssetSwapRepository,
  quoteIdOfSwapId,
  type Outcome,
  type QuoteInput,
} from "@arkade-os/swap";
import { renderSVG } from "uqr";
// The solver for these routes on mainnet. The mainnet registry doesn't list it yet.
import betaSolverCard from "./beta-solver.card.json" with { type: "json" };

const OPERATOR_URL = "https://arkade.computer";
const EXPLORER = "https://mempool.space";
const BTC = btcOn("arkade", "bitcoin");
// Not the mutinynet page's names, so the two pages never share a key, a saved swap or a lock
const KEY_STORE = "arkade-swap-mainnet:key";
const JOB_STORE = "arkade-swap-mainnet:job";
const TAB_LOCK = "arkade-swap-mainnet";
// A deposit can pay only after a block confirmation: about 10 minutes, often longer.
// 45 minutes still lets through a 1-hour invoice, the BOLT11 default, pasted a while after it was made.
const MIN_INVOICE_LIFETIME_S = 2700;
const FINAL: ReadonlySet<Outcome> = new Set([
  "paid", "claimed", "filled", "refunded", "lapsed", "cancelled", "failed",
]);

/** One swap in progress, saved so a reload resumes it. Amounts are sats as strings. */
type Job =
  | { kind: "btc-ln"; invoice: string; need: string; fee: string; maxFee: string; quoteId?: string }
  | { kind: "ln-btc"; address: string; take: string; give: string; pay: string; maxFee: string; receiveId: string; bolt11: string; quoteId?: string }
  | { kind: "withdraw"; address: string; give: string; quoteId?: string };

/** The fields each kind of job needs, checked before a saved job runs. */
const NEEDS: Record<Job["kind"], string[]> = {
  "btc-ln": ["invoice", "need", "fee", "maxFee"],
  "ln-btc": ["address", "take", "give", "pay", "maxFee", "receiveId", "bolt11"],
  withdraw: ["address", "give"],
};
const isJob = (j: any): j is Job =>
  Object.hasOwn(NEEDS, j?.kind) && NEEDS[j.kind as Job["kind"]].every((f) => typeof j[f] === "string");

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const sats = (n: bigint | number | string) => `${BigInt(n).toLocaleString("en-US")} sats`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// One tab at a time: a second tab would run the same saved swap and wallet twice
const firstTab = await new Promise<boolean>((resolve) =>
  navigator.locks.request(TAB_LOCK, { ifAvailable: true }, (lock) => {
    resolve(lock !== null);
    return lock ? new Promise<void>(() => {}) : undefined; // held until the tab closes
  }),
);
if (!firstTab) {
  const main = document.querySelector("main")!;
  main.textContent = "Arkade Swap is already open in another tab.";
  main.inert = false;
  throw new Error("Arkade Swap is already open in another tab");
}

// The page stays inert until the end of this module, so a failed start has to release it
function startFailed(err: unknown): never {
  const main = document.querySelector("main")!;
  main.textContent = `Arkade Swap could not start (${(err as Error).message}). Reload the page to try again.`;
  main.inert = false;
  throw err;
}

// The swap wallet: a key kept in this browser, created on the first visit
let keyHex = localStorage.getItem(KEY_STORE);
if (!keyHex) {
  keyHex = SingleKey.fromRandomBytes().toHex();
  localStorage.setItem(KEY_STORE, keyHex);
}
const wallet = await Wallet.create({
  identity: SingleKey.fromHex(keyHex),
  operatorProvider: new RestOperatorProvider(OPERATOR_URL),
  // The default settlement config boards confirmed deposits by itself, about once a minute
}).catch(startFailed);
const client = createSwapClient({
  wallet,
  repository: new IndexedDbAssetSwapRepository(),
  discovery: { localCards: [{ card: betaSolverCard, network: "bitcoin" }] },
});
await client.ready.catch(startFailed);

// ── Rendering ────────────────────────────────────────────────────────────────

const STEPS: Record<Job["kind"], string[]> = {
  "btc-ln": ["Send bitcoin", "Wait for confirmation", "Board into Arkade", "Pay the invoice"],
  "ln-btc": ["Pay the Lightning invoice", "Claim into Arkade", "Send onchain", "Confirm onchain"],
  withdraw: ["Send onchain", "Confirm onchain"],
};

function show(job: Job, step: number, message: string, pay?: { label: string; text: string; qr: string }) {
  $("status").hidden = false;
  $("reset").hidden = true;
  for (const f of ["form-btc-ln", "form-ln-btc"]) $(f).hidden = true;
  $("steps").innerHTML = STEPS[job.kind]
    .map((s, i) => `<li class="${i < step ? "done" : i === step ? "current" : ""}">${s}</li>`)
    .join("");
  $("message").textContent = message;
  $("pay-box").hidden = !pay;
  if (pay) {
    $("pay-label").textContent = pay.label;
    $("pay-text").textContent = pay.text;
    $("qr").innerHTML = renderSVG(pay.qr, { border: 2 });
  }
}

function finish(job: Job, step: number, message: string) {
  show(job, step, message);
  localStorage.removeItem(JOB_STORE);
  $("reset").hidden = false;
}

function fail(err: unknown) {
  const e = err as Error;
  $("status").hidden = false;
  $("message").textContent = `${e.name}: ${e.message}`;
  $("reset").hidden = false;
}

// ── Swap plumbing ────────────────────────────────────────────────────────────

const save = (job: Job) => localStorage.setItem(JOB_STORE, JSON.stringify(job));

/** Calls `onOutcome` with the swap's current outcome and every change, and resolves on a final one. */
function follow(id: string, onOutcome: (o: Outcome, blocked?: string) => void): Promise<Outcome> {
  return new Promise((resolve) => {
    const off = client.onUpdate(({ swap, outcome }) => {
      if (swap.id !== id) return;
      onOutcome(outcome, swap.blockedReason);
      // A swept swap needs this one call; on a blocked swap it changes nothing and throws
      if (outcome === "needs_recovery") client.recover(id).catch(() => {});
      if (FINAL.has(outcome)) {
        queueMicrotask(() => off());
        resolve(outcome);
      }
    });
  });
}

/**
 * Quotes and funds `input` once. The quote id is saved before funding, so a reload
 * after `accept` finds the swap instead of paying twice.
 */
async function fundOnce(job: Job & { quoteId?: string }, input: QuoteInput, maxFee?: bigint): Promise<string> {
  if (job.quoteId) {
    const known = (await client.swaps()).find((s) => quoteIdOfSwapId(s.id) === job.quoteId);
    if (known) return known.id;
  }
  const quote = await client.quote(input);
  if (maxFee !== undefined && quote.fee.amount > maxFee) {
    throw new Error(`The fee is now ${sats(quote.fee.amount)}, more than the ${sats(maxFee)} quoted. Start a new swap.`);
  }
  job.quoteId = quote.id;
  save(job);
  return (await client.accept(quote)).id;
}

// ── Bitcoin → Lightning: board a deposit, then pay the invoice ───────────────

async function startBtcLn(invoice: string) {
  const quote = await client.quote({ give: BTC, to: invoice });
  const { instrument } = quote.route.take;
  const { available } = await wallet.getBalance();
  const lifetime = instrument.kind === "invoice" ? instrument.expiresAt - Date.now() / 1000 : Infinity;
  if (BigInt(available) < quote.give.amount && lifetime < MIN_INVOICE_LIFETIME_S) {
    throw new Error(
      `This invoice expires in ${Math.max(0, Math.floor(lifetime / 60))} minutes. A deposit needs a block confirmation before it can pay, which takes about 10 minutes and often longer. Use an invoice that stays valid for at least an hour.`,
    );
  }
  // shortcut: allows 10% fee drift between this quote and the one at payment time
  const maxFee = quote.fee.amount + quote.fee.amount / 10n + 1n;
  const job: Job = {
    kind: "btc-ln",
    invoice,
    need: String(quote.give.amount),
    fee: String(quote.fee.amount),
    maxFee: String(maxFee),
  };
  save(job);
  await runBtcLn(job);
}

async function runBtcLn(job: Extract<Job, { kind: "btc-ln" }>) {
  if (!job.quoteId) {
    const address = await wallet.getBoardingAddress();
    for (;;) {
      // One failed request mustn't end a wait that can last an hour: try again on the next tick
      const balance = await wallet.getBalance().catch((e: unknown) => console.warn("Balance check failed", e));
      if (!balance) {
        await sleep(5_000);
        continue;
      }
      const need = BigInt(job.need);
      if (BigInt(balance.available) >= need) break;
      const missing = need - BigInt(balance.available) - BigInt(balance.boarding.total);
      if (missing > 0n) {
        const btc = (Number(missing) / 1e8).toFixed(8);
        show(job, 0, `Send ${sats(missing)} to this address. It covers the invoice and the solver's fee of ${sats(job.fee)}.`, {
          label: "Deposit address",
          text: address,
          qr: `bitcoin:${address.toUpperCase()}?amount=${btc}`,
        });
      } else if (balance.boarding.unconfirmed > 0) {
        show(job, 1, "Deposit seen. Waiting for one confirmation.");
      } else {
        show(job, 2, "Deposit confirmed. The wallet joins the next batch swap to bring it into Arkade.");
      }
      await sleep(5_000);
    }
  }
  show(job, 3, "Paying the invoice through a solver…");
  const id = await fundOnce(job, { give: BTC, to: job.invoice }, BigInt(job.maxFee));
  const outcome = await follow(id, (o, blocked) =>
    show(job, 3, blocked ? `Blocked: ${blocked}` : `Paying the invoice: ${o}`),
  );
  if (outcome === "paid") finish(job, 4, "Paid. The solver paid the Lightning invoice.");
  else finish(job, 3, `The payment ended as ${outcome}. Any sats that came back are in the swap wallet below.`);
}

// ── Lightning → Bitcoin: receive over Lightning, then pay the address ────────

async function startLnBtc(address: string, amount: bigint) {
  // Price the onchain leg first: the invoice must bring in what that leg costs
  const quote = await client.quote({ give: BTC, to: address, amount, amountOn: "take" });
  const request = await client.receive({ via: "lightning", amount: quote.give.amount });
  const job: Job = {
    kind: "ln-btc",
    address,
    take: String(amount),
    give: String(quote.give.amount),
    pay: String(request.give.amount),
    // shortcut: the onchain fee follows the network's fee rate, so allow 25% drift
    maxFee: String(quote.fee.amount + quote.fee.amount / 4n + 1n),
    receiveId: request.id,
    bolt11: request.artifact.bolt11,
  };
  save(job);
  await runLnBtc(job);
}

async function runLnBtc(job: Extract<Job, { kind: "ln-btc" }>) {
  if (!job.quoteId) {
    const invoice = { label: "Lightning invoice", text: job.bolt11, qr: `lightning:${job.bolt11.toUpperCase()}` };
    const received = await follow(job.receiveId, (o) => {
      if (o === "funded") show(job, 1, "Payment received. Claiming it into Arkade…");
      else if (!FINAL.has(o)) {
        const fees = BigInt(job.pay) - BigInt(job.take);
        show(job, 0, `Pay this invoice of ${sats(job.pay)} from any Lightning wallet. About ${sats(job.take)} arrive at your address, after ${sats(fees)} in fees.`, invoice);
      }
    });
    if (received !== "claimed") {
      return finish(job, 0, `The Lightning payment ended as ${received}. Nothing left your wallet.`);
    }
  }
  await payOut(job, BigInt(job.maxFee), 2);
}

/** Sends `job.give` sats from the swap wallet to `job.address` through a solver. */
async function payOut(job: Extract<Job, { kind: "ln-btc" | "withdraw" }>, maxFee: bigint | undefined, step: number) {
  show(job, step, "Sending onchain through a solver…");
  const id = await fundOnce(job, { give: BTC, to: job.address, amount: BigInt(job.give), amountOn: "give" }, maxFee);
  const outcome = await follow(id, (o, blocked) => {
    if (blocked) show(job, step + 1, `Blocked: ${blocked}`);
    else if (o === "funded") show(job, step + 1, "The solver is locking the bitcoin onchain. The wallet then claims it to your address.");
    else if (!FINAL.has(o)) show(job, step, `Sending onchain: ${o}`);
  });
  if (outcome === "claimed") {
    finish(job, step + 2, "Done. The bitcoin reached your address.");
    $("message").insertAdjacentHTML("beforeend", ` <a href="${EXPLORER}/address/${encodeURIComponent(job.address)}">View it on the explorer</a>.`);
  } else {
    finish(job, step + 1, `The onchain payment ended as ${outcome}. Any sats that came back are in the swap wallet below.`);
  }
}

// ── Wiring ───────────────────────────────────────────────────────────────────

function run(job: Job) {
  const go = job.kind === "btc-ln" ? runBtcLn(job) : job.kind === "ln-btc" ? runLnBtc(job) : payOut(job, undefined, 0);
  go.catch(fail);
}

// Set before a start's first await: JOB_STORE stays empty until the start has a quote
let busy = false;
const idle = () => !busy && !localStorage.getItem(JOB_STORE);

function selectTab(kind: "btc-ln" | "ln-btc") {
  for (const k of ["btc-ln", "ln-btc"] as const) {
    $(`tab-${k}`).setAttribute("aria-selected", String(k === kind));
    $(`form-${k}`).hidden = k !== kind;
  }
}
$("tab-btc-ln").onclick = () => idle() && selectTab("btc-ln");
$("tab-ln-btc").onclick = () => idle() && selectTab("ln-btc");

function onSubmit(id: string, start: () => Promise<void>) {
  $<HTMLFormElement>(id).onsubmit = (e) => {
    e.preventDefault();
    if (!idle()) return;
    busy = true;
    const button = $<HTMLFormElement>(id).querySelector("button")!;
    button.disabled = true;
    // Through then(), a synchronous throw in start() still reaches fail and finally
    Promise.resolve().then(start).catch(fail).finally(() => {
      busy = false;
      button.disabled = false;
    });
  };
}
onSubmit("form-btc-ln", () => startBtcLn($<HTMLTextAreaElement>("invoice").value.trim()));
onSubmit("form-ln-btc", () =>
  startLnBtc($<HTMLInputElement>("address").value.trim(), BigInt($<HTMLInputElement>("amount").value)),
);
onSubmit("withdraw", async () => {
  const { available } = await wallet.getBalance();
  if (!available) throw new Error("The swap wallet is empty.");
  const job: Job = { kind: "withdraw", address: $<HTMLInputElement>("withdraw-address").value.trim(), give: String(available) };
  await payOut(job, undefined, 0); // fundOnce saves the job once it has a quote
});

$("copy").onclick = () => navigator.clipboard.writeText($("pay-text").textContent ?? "");
$("reset").onclick = () => {
  localStorage.removeItem(JOB_STORE);
  location.reload();
};
$("key").textContent = keyHex;
$("key").onclick = () => $("key").classList.remove("blur");
$("key").onkeydown = (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault(); // Space would scroll the page
  $("key").click();
};

async function refreshBalance() {
  const b = await wallet.getBalance().catch(() => undefined);
  if (b) $("balance").textContent = `${sats(b.available)}${b.boarding.total ? ` + ${sats(b.boarding.total)} boarding` : ""}`;
}
void refreshBalance();
setInterval(refreshBalance, 10_000);

const saved = localStorage.getItem(JOB_STORE);
if (saved) {
  let job: unknown;
  try {
    job = JSON.parse(saved);
  } catch {}
  if (isJob(job)) {
    if (job.kind !== "withdraw") selectTab(job.kind);
    run(job);
  } else {
    localStorage.removeItem(JOB_STORE); // unreadable or missing a field, so start fresh rather than lock the page
  }
}
document.querySelector("main")!.inert = false;
