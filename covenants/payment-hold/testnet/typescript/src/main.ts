import {
  Arkade,
  InMemoryContractRepository,
  InMemoryWalletRepository,
  MnemonicIdentity,
  RestIndexerProvider,
  RestOperatorProvider,
  Wallet,
} from "@arkade-os/sdk";
import { renderSVG } from "uqr";
import {
  ASSET_HOLD_CARRIER_SATS,
  assertContractRefusal,
  bytesToHex,
  DUST_SATS,
} from "./lib/contracts.ts";
import {
  authorizeHold,
  captureHold,
  findSpendableHoldCoin,
  ForbiddenSpends,
  formatHoldAmount,
  reclaimHold,
  type UnilateralExitVerification,
  verifyUnilateralExitGuarantees,
  voidHold,
} from "./lib/gateway.ts";
import {
  bindCustomerToOffer,
  type CheckoutOffer,
  createCheckoutOffer,
  decodeCheckoutOfferUri,
  encodeCheckoutOfferUri,
  type HoldCurrencyKind,
  type HoldTerms,
  restoreHoldFromPublicChain,
  type VerifiedHoldDerivation,
  verifyAndDeriveHold,
} from "./lib/terms.ts";
import { type HoldStatusSnapshot, watchHoldStatus } from "./lib/watcher.ts";

const OPERATOR_URL = "https://mutinynet.arkade.sh" as const;
const EXPLORER_URL = "https://explorer.mutinynet.arkade.sh" as const;
const DEMO_CUSTOMER_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about" as const;
const DEMO_MERCHANT_MNEMONIC =
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong" as const;

type ViewMode = "split" | "merchant" | "customer";

interface LogEntry {
  time: string;
  kind: "info" | "ok" | "refused" | "error";
  text: string;
  txid?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function shortHex(value: string, head = 10, tail = 8): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function formatUnixTimestamp(seconds: bigint): string {
  const ms = Number(seconds) * 1000;
  if (!Number.isFinite(ms)) return `${seconds}s`;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? `${seconds}s` : d.toISOString();
}

function createDemoMerchantIdentity(): MnemonicIdentity {
  return MnemonicIdentity.fromMnemonic(DEMO_MERCHANT_MNEMONIC, { isMainnet: false });
}

const appEl = document.querySelector<HTMLDivElement>("#app")!;

const params = new URLSearchParams(window.location.search);
const initialRole = params.get("role");

const state: {
  ready: boolean;
  busy: string | null;
  viewMode: ViewMode;
  formKind: HoldCurrencyKind;
  formHoldAmount: string;
  formAssetId: string;
  formAssetTicker: string;
  formAssetDecimals: number;
  formDurationSec: number;
  formDescription: string;
  restoreTxidInput: string;
  offerUriInput: string;
  captureInput: string;
  currentOffer: CheckoutOffer | null;
  currentOfferUri: string;
  activeTerms: HoldTerms | null;
  merchantDerivation: VerifiedHoldDerivation | null;
  customerDerivation: VerifiedHoldDerivation | null;
  fundingTxid: string | null;
  snapshot: HoldStatusSnapshot | null;
  exitVerification: UnilateralExitVerification | null;
  customerAddress: string;
  customerPubkey: string;
  customerSats: bigint;
  customerRecoverableSats: bigint;
  customerAssets: Array<{ assetId: string; amount: bigint }>;
  merchantAddress: string;
  merchantPubkey: string;
  merchantSats: bigint;
  merchantAssets: Array<{ assetId: string; amount: bigint }>;
  logs: LogEntry[];
} = {
  ready: false,
  busy: "Connecting to Mutinynet Arkade operator…",
  viewMode:
    initialRole === "merchant" || initialRole === "customer" ? initialRole : "split",
  formKind: "btc",
  formHoldAmount: "1000",
  formAssetId: "",
  formAssetTicker: "tUSD",
  formAssetDecimals: 2,
  formDurationSec: 300,
  formDescription: "EV Fast Charger #4 — Max Authorization",
  restoreTxidInput: params.get("txid") ?? "",
  offerUriInput: params.get("offer") ?? "",
  captureInput: "600",
  currentOffer: null,
  currentOfferUri: "",
  activeTerms: null,
  merchantDerivation: null,
  customerDerivation: null,
  fundingTxid: null,
  snapshot: null,
  exitVerification: null,
  customerAddress: "",
  customerPubkey: "",
  customerSats: 0n,
  customerRecoverableSats: 0n,
  customerAssets: [],
  merchantAddress: "",
  merchantPubkey: "",
  merchantSats: 0n,
  merchantAssets: [],
  logs: [],
};

let customerIdentity = MnemonicIdentity.fromMnemonic(DEMO_CUSTOMER_MNEMONIC, {
  isMainnet: false,
});
let merchantIdentity = createDemoMerchantIdentity();
let operatorProvider = new RestOperatorProvider(OPERATOR_URL);
let indexer = new RestIndexerProvider(OPERATOR_URL);
let customerWallet!: Wallet;
let merchantWallet!: Wallet;
let customerArk!: Arkade;
let merchantArk!: Arkade;
let stopActiveWatch: (() => void) | null = null;

const channel =
  typeof BroadcastChannel !== "undefined"
    ? new BroadcastChannel("arkade-payment-hold-gateway")
    : null;

function addLog(kind: LogEntry["kind"], text: string, txid?: string) {
  const now = new Date().toLocaleTimeString([], { hour12: false });
  state.logs.unshift({ time: now, kind, text, txid });
  if (state.logs.length > 60) state.logs.pop();
  render();
}

async function refreshBalances() {
  if (!state.ready) return;
  const [cBal, mBal] = await Promise.all([
    customerWallet.getBalance(),
    merchantWallet.getBalance(),
  ]);
  state.customerSats = BigInt(cBal.available);
  state.customerRecoverableSats = BigInt(cBal.recoverable);
  state.customerAssets = cBal.assets.filter((a) => a.amount > 0n);
  state.merchantSats = BigInt(mBal.available);
  state.merchantAssets = mBal.assets.filter((a) => a.amount > 0n);

  if (!state.formAssetId && state.customerAssets.length > 0) {
    state.formAssetId = state.customerAssets[0]!.assetId;
  }
  render();
}

function attachWatcher(
  terms: HoldTerms,
  offer?: CheckoutOffer,
  initialFundingTxid: string | null = null,
) {
  if (stopActiveWatch) {
    stopActiveWatch();
    stopActiveWatch = null;
  }
  state.activeTerms = terms;
  state.merchantDerivation = verifyAndDeriveHold(merchantArk, terms, offer);
  state.customerDerivation = verifyAndDeriveHold(customerArk, terms, offer);
  state.snapshot = null;
  state.fundingTxid = initialFundingTxid;
  state.exitVerification = null;
  state.captureInput =
    terms.kind === "btc"
      ? (
          terms.holdAmount > DUST_SATS && terms.holdAmount <= 2n * DUST_SATS
            ? DUST_SATS
            : terms.holdAmount > 600n
              ? 600n
              : terms.holdAmount
        ).toString()
      : ((terms.holdAmount * 6n) / 10n || 1n).toString();

  stopActiveWatch = watchHoldStatus({
    indexer,
    contract: state.merchantDerivation.contract,
    terms,
    pollIntervalMs: 2500,
    onUpdate: (snap) => {
      const prevPhase = state.snapshot?.phase;
      state.snapshot = snap;
      if (snap.holdVtxo && !state.fundingTxid) {
        state.fundingTxid = snap.holdVtxo.txid;
      }
      if (prevPhase && prevPhase !== snap.phase) {
        refreshBalances().catch(() => {});
      }
      render();
    },
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      addLog("error", `Status watcher error: ${msg}`);
    },
  });
}

function applyIncomingOffer(offer: CheckoutOffer, uri?: string) {
  state.currentOffer = offer;
  state.currentOfferUri = uri ?? encodeCheckoutOfferUri(offer);
  state.offerUriInput = state.currentOfferUri;

  if (state.ready) {
    const bound = bindCustomerToOffer(offer, {
      customerPubkey: state.customerPubkey,
      customerAddress: state.customerAddress,
    });
    attachWatcher(bound, offer, null);
  }
  render();
}

channel?.addEventListener("message", (ev) => {
  const msg = ev.data as {
    type?: string;
    offerUri?: string;
    orderId?: string;
    txid?: string;
  };
  if (msg?.type === "offer" && msg.offerUri) {
    if (state.busy) {
      addLog("info", "Ignored peer-tab offer while an action is running");
      return;
    }
    try {
      const offer = decodeCheckoutOfferUri(msg.offerUri);
      applyIncomingOffer(offer, msg.offerUri);
      addLog("info", `Received checkout offer ${offer.orderId.slice(0, 10)}… from peer tab`);
    } catch {
      // Ignore malformed cross-tab messages
    }
  } else if (
    msg?.type === "funded" &&
    msg.txid &&
    msg.orderId &&
    msg.orderId === state.activeTerms?.orderId
  ) {
    state.fundingTxid = msg.txid;
    refreshBalances().catch(() => {});
    render();
  }
});

async function runAction(label: string, fn: () => Promise<void>) {
  if (state.busy) return;
  state.busy = label;
  render();
  try {
    await fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    addLog("error", `${label} failed: ${message}`);
  } finally {
    state.busy = null;
    render();
  }
}

function phaseBadge(phase: HoldStatusSnapshot["phase"] | undefined): string {
  switch (phase) {
    case "authorized":
      return `<span class="pill btc">AUTHORIZED (LOCKED)</span>`;
    case "settling":
      return `<span class="pill warn">SETTLING (INDEXING)</span>`;
    case "captured":
      return `<span class="pill">CAPTURED</span>`;
    case "voided":
      return `<span class="pill warn">VOIDED (REFUNDED)</span>`;
    case "reclaimed":
      return `<span class="pill warn">RECLAIMED BY CUSTOMER</span>`;
    case "exited":
      return `<span class="pill danger">UNILATERALLY EXITED (L1)</span>`;
    default:
      return `<span class="pill secondary">AWAITING AUTHORIZATION</span>`;
  }
}

function renderMerchantPanel(): string {
  const terms = state.activeTerms;
  const snap = state.snapshot;
  const isAuthorized = snap?.phase === "authorized";

  let qrSvg = "";
  if (state.currentOfferUri) {
    try {
      qrSvg = renderSVG(state.currentOfferUri, { border: 1 });
    } catch {
      qrSvg = "";
    }
  }

  let capturePreviewHtml = "";
  if (terms) {
    let cap = 0n;
    try {
      cap = BigInt(state.captureInput || "0");
    } catch {
      cap = 0n;
    }
    const clamped = cap < 0n ? 0n : cap > terms.holdAmount ? terms.holdAmount : cap;
    const rem = terms.holdAmount - clamped;
    const subdustNote =
      terms.kind === "btc" && rem > 0n && rem < DUST_SATS
        ? ` <span class="muted">(sub-dust OP_RETURN script)</span>`
        : "";
    capturePreviewHtml = `
      <div class="split-preview">
        <div class="split-box">
          <div class="label">Merchant Captures (vout 0)</div>
          <div class="val">${escapeHtml(formatHoldAmount(clamped, terms))}</div>
        </div>
        <div class="split-box">
          <div class="label">Customer Remainder (same tx)</div>
          <div class="val">${escapeHtml(formatHoldAmount(rem, terms))}${subdustNote}</div>
        </div>
      </div>
    `;
  }

  const assetFields =
    state.formKind === "asset"
      ? `
        <div class="field full">
          <label>Arkade Asset ID (68-char hex)</label>
          <input id="inp-asset-id" value="${escapeHtml(state.formAssetId)}" placeholder="Issue a demo tUSD asset above or paste an AssetId" />
        </div>
        <div class="field">
          <label>Ticker</label>
          <input id="inp-asset-ticker" value="${escapeHtml(state.formAssetTicker)}" maxlength="10" />
        </div>
        <div class="field">
          <label>Decimals</label>
          <input id="inp-asset-decimals" type="number" min="0" max="18" step="1" value="${state.formAssetDecimals}" />
        </div>
      `
      : "";

  return `
    <section class="panel">
      <div class="panel-head">
        <h2>Merchant Payment Gateway</h2>
        <span class="pill ${state.formKind === "btc" ? "btc" : "asset"}">${state.formKind === "btc" ? "Bitcoin Sats" : "Arkade Assets"}</span>
      </div>

      <div class="subcard">
        <h3>1. Create Authorization Hold Offer</h3>
        <div class="presets">
          <button class="chip" data-preset="ev">EV Charger (1,000 sats)</button>
          <button class="chip" data-preset="subdust">Sub-Dust Precision (331 sats)</button>
          <button class="chip" data-preset="short">Short Expiry (600 sats / 15s)</button>
          <button class="chip" data-preset="asset">Metered API (500 units tUSD)</button>
        </div>
        <div class="field-grid">
          <div class="field">
            <label>Payment Rail</label>
            <select id="sel-kind">
              <option value="btc" ${state.formKind === "btc" ? "selected" : ""}>Bitcoin (sats)</option>
              <option value="asset" ${state.formKind === "asset" ? "selected" : ""}>Arkade Asset</option>
            </select>
          </div>
          <div class="field">
            <label>${state.formKind === "btc" ? "Max Hold (sats, >= 330)" : "Max Hold (base units)"}</label>
            <input id="inp-hold-amount" type="number" min="1" value="${escapeHtml(state.formHoldAmount)}" />
          </div>
          ${assetFields}
          <div class="field">
            <label>Hold Expiry Window (seconds)</label>
            <input id="inp-duration" type="number" min="3" value="${state.formDurationSec}" />
          </div>
          <div class="field">
            <label>Order Description</label>
            <input id="inp-desc" value="${escapeHtml(state.formDescription)}" />
          </div>
        </div>
        <div class="btn-row">
          <button class="btn primary" id="btn-create-offer" ${state.busy ? "disabled" : ""}>Generate Hold Checkout Offer</button>
        </div>
        ${
          state.currentOfferUri
            ? `
          <div class="qr-row">
            <div class="qr-box">${qrSvg}</div>
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div class="muted">Shareable Checkout Offer URI (syncs across tabs automatically):</div>
              <input readonly value="${escapeHtml(state.currentOfferUri)}" class="mono" />
              <div class="btn-row">
                <button class="btn secondary" id="btn-copy-offer">Copy Offer URI</button>
                <a class="btn secondary" href="?role=customer&amp;offer=${encodeURIComponent(state.currentOfferUri)}" target="_blank" rel="noopener">Open Customer Tab ↗</a>
              </div>
            </div>
          </div>
        `
            : ""
        }
      </div>

      <div class="subcard">
        <h3>2. Serverless Public-Chain Hold Restore</h3>
        <div class="muted">Recover full hold terms, verify the contract Taproot script, and track status from any funding <code>txid</code> alone (via TLV packet <code>0x50</code> — zero database).</div>
        <div style="display:flex;gap:8px;">
          <input id="inp-restore-txid" style="flex:1;" class="mono" placeholder="Paste Mutinynet funding txid…" value="${escapeHtml(state.restoreTxidInput)}" />
          <button class="btn secondary" id="btn-restore-txid" ${state.busy ? "disabled" : ""}>Restore Hold</button>
        </div>
      </div>

      <div class="subcard">
        <h3>3. Settlement Terminal (Capture or Void)</h3>
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          ${phaseBadge(snap?.phase)}
          ${
            snap && terms
              ? `<span class="mono muted">${snap.isExpired ? `Expired (${Math.abs(snap.secondsUntilExpiry)}s ago)` : `Expires in ${snap.secondsUntilExpiry}s`}</span>`
              : ""
          }
        </div>
        ${
          terms
            ? `
          <dl class="kv-list">
            <dt>Order ID</dt><dd>${escapeHtml(shortHex(terms.orderId, 14, 10))}</dd>
            <dt>Max Hold</dt><dd>${escapeHtml(formatHoldAmount(terms.holdAmount, terms))}${terms.kind === "asset" ? ` (+ ${terms.carrierSats} carrier sats)` : ""}</dd>
            <dt>Contract Addr</dt><dd>${escapeHtml(shortHex(state.merchantDerivation?.address ?? "", 18, 12))}</dd>
            ${
              state.fundingTxid
                ? `<dt>Funding Tx</dt><dd><a href="${EXPLORER_URL}/tx/${encodeURIComponent(state.fundingTxid)}" target="_blank" rel="noopener">${escapeHtml(shortHex(state.fundingTxid, 14, 10))} ↗</a></dd>`
                : ""
            }
            ${
              snap?.settlement
                ? `
              <dt>Spend Path</dt><dd>${escapeHtml(snap.settlement.fnName)} (<a href="${EXPLORER_URL}/tx/${encodeURIComponent(snap.settlement.spendingTxid)}" target="_blank" rel="noopener">${escapeHtml(shortHex(snap.settlement.spendingTxid, 12, 8))} ↗</a>)</dd>
              <dt>Captured</dt><dd>${escapeHtml(formatHoldAmount(snap.settlement.capturedAmount, terms))}</dd>
              <dt>Returned</dt><dd>${escapeHtml(formatHoldAmount(snap.settlement.returnedAmount, terms))}</dd>
            `
                : ""
            }
          </dl>
          <div class="field">
            <label>Capture Amount (${terms.kind === "btc" ? `sats: ${DUST_SATS} .. ${terms.holdAmount}` : `base units: 1 .. ${terms.holdAmount}`})</label>
            <div style="display:grid;grid-template-columns:1fr 130px;gap:10px;align-items:center;">
              <input id="rng-capture" type="range" min="${terms.kind === "btc" ? Number(DUST_SATS) : 1}" max="${Number(terms.holdAmount)}" value="${escapeHtml(state.captureInput)}" ${!isAuthorized || state.busy ? "disabled" : ""} />
              <input id="inp-capture" type="number" min="${terms.kind === "btc" ? Number(DUST_SATS) : 1}" max="${Number(terms.holdAmount)}" value="${escapeHtml(state.captureInput)}" ${!isAuthorized || state.busy ? "disabled" : ""} />
            </div>
          </div>
          ${capturePreviewHtml}
          <div class="btn-row">
            <button class="btn ${terms.kind === "btc" ? "btc" : "asset"}" id="btn-capture" ${!isAuthorized || state.busy ? "disabled" : ""}>Capture &amp; Return Remainder</button>
            <button class="btn secondary" id="btn-void" ${!isAuthorized || state.busy ? "disabled" : ""}>Void Hold (100% Refund)</button>
          </div>
        `
            : `<div class="muted">Generate a checkout offer or restore a hold by <code>txid</code> to begin.</div>`
        }
      </div>
    </section>
  `;
}

function renderCustomerPanel(): string {
  const terms = state.activeTerms;
  const snap = state.snapshot;
  const cDeriv = state.customerDerivation;
  const mDeriv = state.merchantDerivation;
  const addressesMatch = Boolean(cDeriv && mDeriv && cDeriv.address === mDeriv.address);
  const canAuthorize = Boolean(
    terms && !state.fundingTxid && (!snap || snap.phase === "awaiting_funding"),
  );
  const canReclaim = Boolean(terms && snap?.phase === "authorized" && snap.isExpired);
  const isAuthorized = snap?.phase === "authorized";
  const canTamperEarlyReclaim = Boolean(isAuthorized && !snap?.isExpired && !state.busy);

  return `
    <section class="panel">
      <div class="panel-head">
        <h2>Customer Wallet &amp; Verifier</h2>
        ${phaseBadge(snap?.phase)}
      </div>

      <div class="subcard">
        <h3>1. Load Merchant Checkout Offer</h3>
        <div style="display:flex;gap:8px;">
          <input id="inp-offer-uri" style="flex:1;" class="mono" placeholder="Paste arkade-hold://checkout/… URI" value="${escapeHtml(state.offerUriInput)}" />
          <button class="btn secondary" id="btn-load-offer" ${state.busy ? "disabled" : ""}>Verify Offer</button>
        </div>
      </div>

      <div class="subcard">
        <h3>2. Independent Contract &amp; Unilateral Exit Audit</h3>
        ${
          terms && cDeriv
            ? `
          <div class="audit-ok">✓ Customer independently derived identical P2TR script (${addressesMatch ? "matches Merchant Gateway bit-for-bit" : "verified"})</div>
          <div class="audit-ok">✓ Unilateral Exit Security: Customer controls all ${cDeriv.exitSecurity.exitLeafCount} exit leaf (${cDeriv.exitSecurity.csvTimelock?.value ?? "?"}s CSV) · Merchant operator-free leaves = ${cDeriv.exitSecurity.merchantHasAnyUnilateralLeaf ? "UNSAFE" : "NONE (0)"}</div>
          <dl class="kv-list">
            <dt>Description</dt><dd>${escapeHtml(terms.description || "—")}</dd>
            <dt>Hold Amount</dt><dd>${escapeHtml(formatHoldAmount(terms.holdAmount, terms))}${terms.kind === "asset" ? ` + ${terms.carrierSats} sats` : ""}</dd>
            <dt>Merchant Key</dt><dd>${escapeHtml(shortHex(terms.merchantPubkey, 14, 10))}</dd>
            <dt>Customer Key</dt><dd>${escapeHtml(shortHex(terms.customerPubkey, 14, 10))}</dd>
            <dt>Release Time</dt><dd>${escapeHtml(formatUnixTimestamp(terms.releaseTime))} (${terms.releaseTime}s)</dd>
            <dt>Derived Address</dt><dd>${escapeHtml(cDeriv.address)}</dd>
          </dl>
          <div class="btn-row">
            <button class="btn ${terms.kind === "btc" ? "btc" : "asset"}" id="btn-authorize" ${!canAuthorize || state.busy ? "disabled" : ""}>Authorize Hold (${escapeHtml(formatHoldAmount(terms.holdAmount, terms))})</button>
            <button class="btn primary" id="btn-reclaim" ${!canReclaim || state.busy ? "disabled" : ""}>Reclaim Expired Hold</button>
            <button class="btn secondary" id="btn-verify-exit" ${!isAuthorized || state.busy ? "disabled" : ""}>Verify L1 Unilateral Exit Proof</button>
          </div>
          ${
            state.exitVerification
              ? `
            <div class="subcard" style="background:#08111f;">
              <h3>Live Unilateral Exit Proof (Operator-Unavailable Simulation)</h3>
              <dl class="kv-list">
                <dt>Customer Paths</dt><dd>${escapeHtml(JSON.stringify(state.exitVerification.customerExitPaths))} (signed L1 CSV tx = ${state.exitVerification.customerSignedL1TxVsize} vB)</dd>
                <dt>Tree Unroll Quote</dt><dd>${state.exitVerification.customerEstimate?.txCount ?? 0} txs · ${state.exitVerification.customerEstimate?.totalFeeSats ?? 0} sats fee</dd>
                <dt>Merchant Paths</dt><dd>[] (0 unilateral leaves)</dd>
                <dt>Merchant L1 CSV</dt><dd>Blocked — ${escapeHtml(state.exitVerification.merchantUnilateralSignError)}</dd>
                <dt>Merchant L1 Cap</dt><dd>Blocked — ${escapeHtml(state.exitVerification.merchantCaptureOnchainError)}</dd>
              </dl>
            </div>
          `
              : ""
          }
        `
            : `<div class="muted">No offer loaded yet. Create an offer on the Merchant Gateway or paste an <code>arkade-hold://checkout/…</code> URI.</div>`
        }
      </div>

      <div class="subcard">
        <h3>3. Covenant &amp; Signature Tamper Lab (Forbidden Spends)</h3>
        <div class="muted">Submit real tampered PSBTs to Mutinynet while a hold is <strong>Authorized</strong> and verify the contract/operator refuses every single violation:</div>
        <div class="btn-row">
          <button class="btn danger-outline" data-tamper="early-reclaim" ${!canTamperEarlyReclaim ? "disabled" : ""}>Customer Early Reclaim</button>
          <button class="btn danger-outline" data-tamper="forged-sig" ${!isAuthorized || state.busy ? "disabled" : ""}>Forged Merchant Sig Capture</button>
          <button class="btn danger-outline" data-tamper="over-capture" ${!isAuthorized || state.busy ? "disabled" : ""}>Merchant Output &gt; Capture</button>
          <button class="btn danger-outline" data-tamper="hijack-remainder" ${!isAuthorized || state.busy ? "disabled" : ""}>Steal Customer Remainder</button>
          <button class="btn danger-outline" data-tamper="hijack-void" ${!isAuthorized || state.busy ? "disabled" : ""}>Redirect Void to Merchant</button>
        </div>
      </div>
    </section>
  `;
}

function render() {
  const customerAssetText =
    state.customerAssets.length > 0
      ? state.customerAssets
          .map((a) => `${a.amount.toString()} (${shortHex(a.assetId, 8, 4)})`)
          .join(" · ")
      : "No Arkade Assets yet";
  const merchantAssetText =
    state.merchantAssets.length > 0
      ? state.merchantAssets
          .map((a) => `${a.amount.toString()} (${shortHex(a.assetId, 8, 4)})`)
          .join(" · ")
      : "0 assets";

  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark">₿</div>
          <div>
            <h1>Arkade Authorize &amp; Capture Payment Gateway</h1>
            <p>Self-custodial Bitcoin &amp; Arkade Asset payment holds with covenant-enforced remainder &amp; customer-only unilateral exit</p>
          </div>
        </div>
        <div class="topbar-controls">
          ${state.busy ? `<span class="pill warn">${escapeHtml(state.busy)}</span>` : `<span class="pill">Mutinynet Connected</span>`}
          <div class="segmented">
            <button data-mode="split" class="${state.viewMode === "split" ? "active" : ""}">Split Sandbox</button>
            <button data-mode="merchant" class="${state.viewMode === "merchant" ? "active" : ""}">Merchant Only</button>
            <button data-mode="customer" class="${state.viewMode === "customer" ? "active" : ""}">Customer Only</button>
          </div>
        </div>
      </header>

      <div class="wallets-strip">
        <div class="wallet-card">
          <div class="wallet-header">
            <span class="wallet-title">Customer Wallet (Demo Signer)</span>
            <div class="btn-row">
              <button class="btn secondary" id="btn-mint-asset" style="padding:4px 10px;font-size:11.5px;" ${!state.ready || state.busy ? "disabled" : ""}>+ Mint 10.00 tUSD Asset</button>
              <button class="btn secondary" id="btn-refresh" style="padding:4px 10px;font-size:11.5px;" ${!state.ready || state.busy ? "disabled" : ""}>Refresh</button>
            </div>
          </div>
          <div class="wallet-balances">
            <span class="wallet-sats">${state.customerSats.toLocaleString("en-US")} sats</span>
            ${state.customerRecoverableSats > 0n ? `<span class="muted">(+ ${state.customerRecoverableSats.toLocaleString("en-US")} recoverable sub-dust)</span>` : ""}
            <span class="muted">Assets: ${escapeHtml(customerAssetText)}</span>
          </div>
          <div class="mono muted">${escapeHtml(state.customerAddress || "Initializing…")}</div>
        </div>

        <div class="wallet-card">
          <div class="wallet-header">
            <span class="wallet-title">Merchant Gateway Wallet</span>
            <button class="btn secondary" id="btn-recycle" style="padding:4px 10px;font-size:11.5px;" ${!state.ready || state.busy || state.merchantSats < DUST_SATS ? "disabled" : ""}>Return Captured Funds to Customer</button>
          </div>
          <div class="wallet-balances">
            <span class="wallet-sats">${state.merchantSats.toLocaleString("en-US")} sats</span>
            <span class="muted">Assets: ${escapeHtml(merchantAssetText)}</span>
          </div>
          <div class="mono muted">${escapeHtml(state.merchantAddress || "Initializing…")}</div>
        </div>
      </div>

      <main class="workspace-grid ${state.viewMode === "split" ? "" : "single"}">
        ${state.viewMode !== "customer" ? renderMerchantPanel() : ""}
        ${state.viewMode !== "merchant" ? renderCustomerPanel() : ""}
      </main>

      <section class="panel log-panel">
        <div class="panel-head">
          <h2>Live Protocol &amp; Covenant Verification Log</h2>
          <span class="muted">${state.logs.length} events</span>
        </div>
        <div class="log-entries">
          ${
            state.logs.length === 0
              ? `<div class="muted">Ready. Generate an authorization hold offer or run a preset scenario above.</div>`
              : state.logs
                  .map(
                    (l) => `
                <div class="log-item ${l.kind}">
                  <span class="muted">[${escapeHtml(l.time)}]</span> ${escapeHtml(l.text)}
                  ${l.txid ? ` — <a href="${EXPLORER_URL}/tx/${encodeURIComponent(l.txid)}" target="_blank" rel="noopener">${escapeHtml(shortHex(l.txid, 12, 8))} ↗</a>` : ""}
                </div>
              `,
                  )
                  .join("")
          }
        </div>
      </section>
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  appEl.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((btn) => {
    btn.onclick = () => {
      state.viewMode = btn.dataset.mode as ViewMode;
      render();
    };
  });

  appEl.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.onclick = () => {
      const preset = btn.dataset.preset;
      if (preset === "ev") {
        state.formKind = "btc";
        state.formHoldAmount = "1000";
        state.formDurationSec = 300;
        state.formDescription = "EV Fast Charger #4 — Max Authorization";
      } else if (preset === "subdust") {
        state.formKind = "btc";
        state.formHoldAmount = "331";
        state.formDurationSec = 300;
        state.formDescription = "Sub-Dust Remainder Precision (331 -> 330 + 1 sat)";
      } else if (preset === "short") {
        state.formKind = "btc";
        state.formHoldAmount = "600";
        state.formDurationSec = 15;
        state.formDescription = "15s Short Hold (Test Customer Reclaim)";
      } else if (preset === "asset") {
        state.formKind = "asset";
        state.formHoldAmount = "500";
        state.formAssetTicker = "tUSD";
        state.formAssetDecimals = 2;
        state.formDurationSec = 300;
        state.formDescription = "Metered AI Session ($5.00 tUSD max hold)";
      }
      render();
    };
  });

  const selKind = appEl.querySelector<HTMLSelectElement>("#sel-kind");
  if (selKind) {
    selKind.onchange = () => {
      state.formKind = selKind.value as HoldCurrencyKind;
      state.formHoldAmount = state.formKind === "btc" ? "1000" : "500";
      render();
    };
  }

  const bindInput = (selector: string, setter: (val: string) => void) => {
    const el = appEl.querySelector<HTMLInputElement>(selector);
    if (el) {
      el.oninput = () => setter(el.value);
    }
  };
  bindInput("#inp-hold-amount", (v) => {
    state.formHoldAmount = v;
  });
  bindInput("#inp-asset-id", (v) => {
    state.formAssetId = v.trim();
  });
  bindInput("#inp-asset-ticker", (v) => {
    state.formAssetTicker = v;
  });
  bindInput("#inp-asset-decimals", (v) => {
    state.formAssetDecimals = v.trim() === "" ? 0 : Number(v);
  });
  bindInput("#inp-duration", (v) => {
    state.formDurationSec = Math.max(3, Number(v) || 60);
  });
  bindInput("#inp-desc", (v) => {
    state.formDescription = v;
  });
  bindInput("#inp-restore-txid", (v) => {
    state.restoreTxidInput = v.trim();
  });
  bindInput("#inp-offer-uri", (v) => {
    state.offerUriInput = v.trim();
  });

  const rngCapture = appEl.querySelector<HTMLInputElement>("#rng-capture");
  const inpCapture = appEl.querySelector<HTMLInputElement>("#inp-capture");
  if (rngCapture) {
    rngCapture.oninput = () => {
      state.captureInput = rngCapture.value;
      render();
    };
  }
  if (inpCapture) {
    inpCapture.oninput = () => {
      state.captureInput = inpCapture.value;
      render();
    };
  }

  const btnRefresh = appEl.querySelector<HTMLButtonElement>("#btn-refresh");
  if (btnRefresh) {
    btnRefresh.onclick = () =>
      runAction("Refreshing balances", async () => {
        await refreshBalances();
        addLog("info", "Synced customer & merchant wallet balances from Mutinynet");
      });
  }

  const btnMint = appEl.querySelector<HTMLButtonElement>("#btn-mint-asset");
  if (btnMint) {
    btnMint.onclick = () =>
      runAction("Minting 10.00 tUSD Arkade Asset", async () => {
        const issued = await customerWallet.assetManager.issue({
          amount: 1_000n,
          metadata: { name: "Gateway Demo USD", ticker: "tUSD", decimals: 2 },
        });
        state.formAssetId = issued.assetId;
        state.formKind = "asset";
        state.formHoldAmount = "500";
        await refreshBalances();
        addLog("ok", `Issued 10.00 tUSD (${shortHex(issued.assetId, 12, 8)})`, issued.arkTxId);
      });
  }

  const btnRecycle = appEl.querySelector<HTMLButtonElement>("#btn-recycle");
  if (btnRecycle) {
    btnRecycle.onclick = () =>
      runAction("Returning merchant funds to customer", async () => {
        const mBal = await merchantWallet.getBalance();
        if (mBal.available >= DUST_SATS) {
          const assets = mBal.assets.filter((a) => a.amount > 0n);
          const txid = await merchantWallet.send({
            address: state.customerAddress,
            amount: Number(mBal.available),
            assets: assets.length > 0 ? assets : undefined,
          });
          await refreshBalances();
          addLog("ok", `Returned ${mBal.available} sats to customer wallet`, txid);
        }
      });
  }

  const btnCreateOffer = appEl.querySelector<HTMLButtonElement>("#btn-create-offer");
  if (btnCreateOffer) {
    btnCreateOffer.onclick = () =>
      runAction("Generating hold offer", async () => {
        const holdAmount = BigInt(state.formHoldAmount || "0");
        if (state.formKind === "asset" && !state.formAssetId) {
          throw new Error("Mint a demo tUSD asset or enter an Arkade Asset ID first");
        }
        const offer = createCheckoutOffer({
          kind: state.formKind,
          holdAmount,
          assetId: state.formKind === "asset" ? state.formAssetId : undefined,
          assetTicker: state.formKind === "asset" ? state.formAssetTicker : undefined,
          assetDecimals: state.formKind === "asset" ? state.formAssetDecimals : undefined,
          carrierSats: state.formKind === "asset" ? ASSET_HOLD_CARRIER_SATS : undefined,
          merchantPubkey: state.merchantPubkey,
          merchantAddress: state.merchantAddress,
          holdDurationSeconds: state.formDurationSec,
          description: state.formDescription,
        });
        const uri = encodeCheckoutOfferUri(offer);
        applyIncomingOffer(offer, uri);
        channel?.postMessage({ type: "offer", offerUri: uri });
        addLog(
          "ok",
          `Created ${offer.kind.toUpperCase()} hold offer (${formatHoldAmount(offer.holdAmount, offer)}) -> contract ${shortHex(state.merchantDerivation?.address ?? "", 16, 10)}`,
        );
      });
  }

  const btnCopyOffer = appEl.querySelector<HTMLButtonElement>("#btn-copy-offer");
  if (btnCopyOffer) {
    btnCopyOffer.onclick = async () => {
      await navigator.clipboard?.writeText(state.currentOfferUri);
      addLog("info", "Copied arkade-hold://checkout URI to clipboard");
    };
  }

  const btnLoadOffer = appEl.querySelector<HTMLButtonElement>("#btn-load-offer");
  if (btnLoadOffer) {
    btnLoadOffer.onclick = () =>
      runAction("Verifying checkout offer", async () => {
        const offer = decodeCheckoutOfferUri(state.offerUriInput);
        applyIncomingOffer(offer, state.offerUriInput);
        addLog("ok", `Independently verified offer ${shortHex(offer.orderId, 12, 8)}`);
      });
  }

  const btnRestore = appEl.querySelector<HTMLButtonElement>("#btn-restore-txid");
  if (btnRestore) {
    btnRestore.onclick = () =>
      runAction("Restoring hold from public chain", async () => {
        if (!state.restoreTxidInput) throw new Error("Enter a Mutinynet funding txid");
        const restored = await restoreHoldFromPublicChain(
          merchantArk,
          indexer,
          state.restoreTxidInput,
        );
        state.currentOffer = null;
        state.currentOfferUri = "";
        state.offerUriInput = "";
        attachWatcher(restored.terms, undefined, restored.txid);
        addLog(
          "ok",
          `Restored ${restored.terms.kind.toUpperCase()} hold from TLV 0x50 (${formatHoldAmount(restored.terms.holdAmount, restored.terms)})`,
          restored.txid,
        );
      });
  }

  const btnAuthorize = appEl.querySelector<HTMLButtonElement>("#btn-authorize");
  if (btnAuthorize) {
    btnAuthorize.onclick = () =>
      runAction("Authorizing payment hold", async () => {
        const termsToFund = state.activeTerms;
        if (!termsToFund) throw new Error("No hold terms loaded");
        const res = await authorizeHold(customerWallet, customerArk, termsToFund);
        if (state.activeTerms?.orderId === termsToFund.orderId) {
          state.fundingTxid = res.txid;
        }
        state.restoreTxidInput = res.txid;
        channel?.postMessage({
          type: "funded",
          orderId: termsToFund.orderId,
          txid: res.txid,
        });
        await refreshBalances();
        addLog(
          "ok",
          `Authorized ${formatHoldAmount(termsToFund.holdAmount, termsToFund)} hold`,
          res.txid,
        );
      });
  }

  const btnCapture = appEl.querySelector<HTMLButtonElement>("#btn-capture");
  if (btnCapture) {
    btnCapture.onclick = () =>
      runAction("Capturing hold & returning remainder", async () => {
        const termsToCapture = state.activeTerms;
        if (!termsToCapture) throw new Error("No active hold");
        const capAmt = BigInt(state.captureInput || "0");
        const res = await captureHold(merchantArk, termsToCapture, capAmt);
        await refreshBalances();
        addLog(
          "ok",
          `Captured ${formatHoldAmount(res.capturedAmount, termsToCapture)} & returned ${formatHoldAmount(res.returnedAmount, termsToCapture)} in same tx`,
          res.txid,
        );
      });
  }

  const btnVoid = appEl.querySelector<HTMLButtonElement>("#btn-void");
  if (btnVoid) {
    btnVoid.onclick = () =>
      runAction("Voiding hold (100% refund)", async () => {
        const termsToVoid = state.activeTerms;
        if (!termsToVoid) throw new Error("No active hold");
        const res = await voidHold(merchantArk, termsToVoid);
        await refreshBalances();
        addLog(
          "ok",
          `Voided hold — returned ${formatHoldAmount(res.returnedAmount, termsToVoid)} to customer`,
          res.txid,
        );
      });
  }

  const btnReclaim = appEl.querySelector<HTMLButtonElement>("#btn-reclaim");
  if (btnReclaim) {
    btnReclaim.onclick = () =>
      runAction("Reclaiming expired hold", async () => {
        const termsToReclaim = state.activeTerms;
        if (!termsToReclaim) throw new Error("No active hold");
        const res = await reclaimHold(customerArk, termsToReclaim);
        await refreshBalances();
        addLog(
          "ok",
          `Customer reclaimed expired hold (${formatHoldAmount(res.returnedAmount, termsToReclaim)})`,
          res.txid,
        );
      });
  }

  const btnVerifyExit = appEl.querySelector<HTMLButtonElement>("#btn-verify-exit");
  if (btnVerifyExit) {
    btnVerifyExit.onclick = () =>
      runAction("Verifying unilateral L1 exit guarantees", async () => {
        if (!state.activeTerms || !state.customerDerivation) throw new Error("No active hold");
        const coin = await findSpendableHoldCoin(
          state.customerDerivation.contract,
          state.activeTerms,
        );
        state.exitVerification = await verifyUnilateralExitGuarantees({
          customerWallet,
          merchantWallet,
          customerArk,
          merchantArk,
          customerIdentity,
          merchantIdentity,
          indexer,
          terms: state.activeTerms,
          holdCoin: coin,
        });
        addLog(
          "ok",
          `Verified L1 unilateral exit: customer signed ${state.exitVerification.customerSignedL1TxVsize} vB CSV tx; merchant has 0 unilateral leaves`,
        );
      });
  }

  appEl.querySelectorAll<HTMLButtonElement>("[data-tamper]").forEach((btn) => {
    btn.onclick = () => {
      const tamperKind = btn.dataset.tamper!;
      runAction(`Testing forbidden spend (${tamperKind})`, async () => {
        if (!state.activeTerms || !state.merchantDerivation) throw new Error("No active hold");
        const terms = state.activeTerms;
        const coin = await findSpendableHoldCoin(state.merchantDerivation.contract, terms);

        if (tamperKind === "early-reclaim") {
          const nowSec = BigInt(Math.floor(Date.now() / 1000));
          if (nowSec >= terms.releaseTime - 1n) {
            throw new Error(
              "Hold has already expired (or is within 1s of expiry); early-reclaim probe skipped so hold is not settled",
            );
          }
          const refused = await assertContractRefusal(
            ForbiddenSpends.earlyReclaim(customerArk, terms, coin),
            "covenant",
            "Early reclaim before releaseTime",
            { expectedOpcode: "OP_VERIFY" },
          );
          addLog("refused", `[Contract Refused Early Reclaim] ${refused.rawMessage}`);
        } else if (tamperKind === "forged-sig") {
          const refused = await assertContractRefusal(
            ForbiddenSpends.unauthorizedCaptureToOperator(
              customerArk,
              customerIdentity,
              operatorProvider,
              terms,
              coin,
            ),
            "signature",
            "Forged merchant signature on capture",
          );
          addLog("refused", `[Operator Refused Forged Signature] ${refused.rawMessage}`);
        } else if (tamperKind === "over-capture") {
          const held =
            terms.kind === "btc"
              ? BigInt(coin.value)
              : (coin.assets ?? [])
                  .filter((a) => a.assetId === terms.assetId)
                  .reduce((s, a) => s + BigInt(a.amount), 0n);
          const minCap = terms.kind === "btc" ? DUST_SATS : 1n;
          // If held > minCap, witness minCap while taking all `held` in vout 0.
          // If held === minCap (no room to inflate output within input value), witness held + 1
          // while taking `held` in vout 0 — still refused by covenant without settling the hold.
          const [witnessed, actual] =
            held > minCap ? [minCap, held] : [held + 1n, held];
          const refused = await assertContractRefusal(
            ForbiddenSpends.overCaptureOutputInflation(
              merchantArk,
              terms,
              coin,
              witnessed,
              actual,
            ),
            "covenant",
            "Output exceeds witnessed captureAmount",
          );
          addLog("refused", `[Contract Refused Over-Capture] ${refused.rawMessage}`);
        } else if (tamperKind === "hijack-remainder") {
          const cap =
            terms.kind === "btc" ? DUST_SATS : (terms.holdAmount / 2n || 1n);
          const refused = await assertContractRefusal(
            ForbiddenSpends.redirectRemainderToMerchant(merchantArk, terms, coin, cap),
            "covenant",
            "Customer remainder redirected to merchant",
            { expectedOpcode: "OP_EQUALVERIFY" },
          );
          addLog("refused", `[Contract Refused Remainder Theft] ${refused.rawMessage}`);
        } else if (tamperKind === "hijack-void") {
          const refused = await assertContractRefusal(
            ForbiddenSpends.redirectVoidToMerchant(merchantArk, terms, coin),
            "covenant",
            "Void payout redirected to merchant",
            { expectedOpcode: "OP_EQUALVERIFY" },
          );
          addLog("refused", `[Contract Refused Void Redirect] ${refused.rawMessage}`);
        }
      });
    };
  });
}

async function boot() {
  render();
  try {
    operatorProvider = new RestOperatorProvider(OPERATOR_URL);
    indexer = new RestIndexerProvider(OPERATOR_URL);

    [customerWallet, merchantWallet, customerArk, merchantArk] = await Promise.all([
      Wallet.create({
        identity: customerIdentity,
        operatorProvider: new RestOperatorProvider(OPERATOR_URL),
        settlementConfig: false,
        walletMode: "static",
        storage: {
          walletRepository: new InMemoryWalletRepository(),
          contractRepository: new InMemoryContractRepository(),
        },
      }),
      Wallet.create({
        identity: merchantIdentity,
        operatorProvider: new RestOperatorProvider(OPERATOR_URL),
        settlementConfig: false,
        walletMode: "static",
        storage: {
          walletRepository: new InMemoryWalletRepository(),
          contractRepository: new InMemoryContractRepository(),
        },
      }),
      Arkade.connect({
        service: { operatorUrl: OPERATOR_URL },
        identity: customerIdentity,
      }),
      Arkade.connect({
        service: { operatorUrl: OPERATOR_URL },
        identity: merchantIdentity,
      }),
    ]);

    const [cAddr, mAddr, cPub, mPub] = await Promise.all([
      customerWallet.getAddress(),
      merchantWallet.getAddress(),
      customerIdentity.xOnlyPublicKey(),
      merchantIdentity.xOnlyPublicKey(),
    ]);
    state.customerAddress = cAddr;
    state.merchantAddress = mAddr;
    state.customerPubkey = bytesToHex(cPub);
    state.merchantPubkey = bytesToHex(mPub);
    state.ready = true;
    state.busy = null;

    await refreshBalances();
    addLog("ok", "Connected Customer Wallet & Merchant Payment Gateway to Mutinynet");

    if (state.offerUriInput) {
      const offer = decodeCheckoutOfferUri(state.offerUriInput);
      applyIncomingOffer(offer, state.offerUriInput);
    } else if (state.restoreTxidInput) {
      const restored = await restoreHoldFromPublicChain(
        merchantArk,
        indexer,
        state.restoreTxidInput,
      );
      state.currentOffer = null;
      state.currentOfferUri = "";
      state.offerUriInput = "";
      attachWatcher(restored.terms, undefined, restored.txid);
      addLog("ok", "Restored hold from URL ?txid= parameter", restored.txid);
    }
  } catch (err) {
    state.busy = null;
    addLog("error", `Initialization failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

boot();
