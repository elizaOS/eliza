// spec/os/browser/pageCommands.md, "Story: Run a website task step only on the page it was planned for"; spec/os/browser/surface/commands.md, "Reading needs the shown, loaded page, and a paused page is never driven or observed"
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Effect } from "effect";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { afterAll, describe, expect, it } from "vitest";
import {
  classifyActionConsequence,
  COMMIT_CONTROL,
  dismissBlockerCommand,
  pageCommand,
  type PageCommandHost,
} from "../browser/src/page-command.mjs";
import { needsGrant, type ControlFacts } from "../gen/os__browser__pageCommands.ts";
import {
  pageGuidance,
  walkthroughGuidanceHud,
  type PageGuidanceHost,
} from "../browser/src/page-guidance.mjs";
import {
  classifyElementConsequence,
  createClefDecisionRouter,
  createClefWalkthroughPlanner,
  createOpenAICompatiblePlanner,
  createPlaywrightWalkthroughTransport,
  createWalkthroughEngine,
  detectDarkPatterns,
  formatObservationCompact,
  formatPlannerPrompt,
  formatTelemetryJsonl,
  isOriginAllowed,
  parsePlannerAction,
  redactSensitiveText,
  sanitizeObservationForPlanner,
  stripUrlQuery,
  verifyCompletionQuotes,
} from "../browser/src/walkthrough-engine.mjs";

const portal = "https://secure.portal.example";
const paySub = "https://pay.portal.example";
const untrusted = "https://evil.example";
const embedHost = "https://host.app.example";

const readPageSource = readFileSync(
  new URL("../android/browser-surface/resources/read-page.js", import.meta.url),
  "utf8",
);
const pageCommandSource = pageCommand.toString();
const pageGuidanceSource = pageGuidance.toString();
const walkthroughGuidanceHudSource = walkthroughGuidanceHud.toString();

let browser: Browser | undefined;
let page: Page;

async function ensureBrowser(): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    await context.route(/^https:\/\/[a-z0-9.-]+\.example\//, (route) => {
      const url = new URL(route.request().url());
      const body = fixtures[`${url.origin}${url.pathname}`] ?? "<!doctype html><main><h1>Loaded</h1><p>Done</p></main>";
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    });
    page = await context.newPage();
  }
  return page;
}

afterAll(async () => {
  await browser?.close();
});

const asText = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : fallback;
const urlToString = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
const parseJsonRecord = (body: unknown): Record<string, unknown> =>
  JSON.parse(typeof body === "string" ? body : "{}") as Record<string, unknown>;
const sleepMs = (ms: number): Promise<void> => Effect.runPromise(Effect.sleep(ms));

const runPageCmd = (
  cmd: Record<string, unknown>,
  snapshotId: string | null = null,
): Promise<Record<string, unknown>> =>
  page.evaluate<Record<string, unknown>>(
    `(${pageCommandSource})(${JSON.stringify(cmd)}, ${JSON.stringify(snapshotId)}, ${JSON.stringify(cmd?.validateOnly === true)})`,
  );

const makePolicy = (
  origin: string,
  selector: string,
  action: string,
  extra: Record<string, unknown> = {},
) => ({
  origin,
  expiresAt: Date.now() + 60_000,
  guidanceScope: "wt-1",
  expectedSelector: selector,
  targets: [{ selector, action }],
  ...extra,
});

const fixtures: Record<string, string> = {
  [`${portal}/dashboard`]: `<!doctype html><html lang="en"><body>
    <header>
      <nav><a href="/accounts">Accounts</a><button type="button" id="signout">Sign out</button></nav>
    </header>
    <main>
      <h1>Account Dashboard</h1>
      <p class="tip">Please sign in from a trusted device when traveling abroad.</p>
      <article class="card">
        <h2>Rewards Card (...4821)</h2>
        <p>Statement balance: $482.15</p>
        <p>Minimum payment due: $35.00</p>
        <button type="button" id="pay-card" onclick="location.hash='#pay'; document.getElementById('view-state').textContent='Payment step 1';">Pay card</button>
      </article>
      <article class="card">
        <h2>Everyday Shopping</h2>
        <span class="badge">Sponsored</span>
        <p>Featured Battery Pack $19.99</p>
        <a id="ad-link" href="/item-sponsored">View sponsored pack</a>
      </article>
      <form id="wizard-form" method="get" action="/review">
        <label>Payment note <input id="note" type="text"></label>
        <button type="submit" id="continue-btn">Continue</button>
        <button type="submit" id="final-submit">Submit payment</button>
        <button type="button" id="pay-now-btn">Pay $482.15</button>
        <button type="button" id="add-cart-btn">Add to Cart</button>
        <button type="button" id="cancel-svc-btn">Cancel service</button>
      </form>
      <p id="view-state">Overview</p>
      <a id="sub-link" href="${paySub}/checkout">Open billing portal</a>
      <a id="evil-link" href="${untrusted}/phish">External offer</a>
      <a id="blank-sub" href="${paySub}/statements" target="_blank">Statements tab</a>
    </main>
    <footer><p>Please sign in to access archived paper records.</p></footer>
  </body></html>`,

  [`${portal}/widgets`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Payment &amp; Schedule Form</h1>
      <custom-combobox id="funding"></custom-combobox>
      <custom-radios id="amount-choice"></custom-radios>
      <custom-date id="shadow-date"></custom-date>
      <div id="bs-date-wrap">
        <label for="visit-date">Visit date</label>
        <input id="visit-date" type="text" placeholder="dd/mm/yyyy" data-provide="datepicker">
        <div class="datepicker-days" style="display:none">
          <table><tbody><tr>
            <td class="day">14</td>
            <td class="day">15</td>
            <td class="day disabled">16</td>
          </tr></tbody></table>
        </div>
      </div>
      <div id="composer-wrap">
        <label id="msg-label">Care message</label>
        <div id="composer" contenteditable="true" role="textbox" aria-labelledby="msg-label" style="min-height:24px;border:1px solid #999"></div>
      </div>
      <label id="upload-trigger" for="hidden-file" style="display:inline-block;padding:4px 8px;border:1px solid #333">Upload insurance card</label>
      <input id="hidden-file" type="file" accept=".pdf,image/*" style="display:none">
      <input id="visible-file" type="file" accept=".pdf" aria-label="Attach lab report">
      <table id="table-form">
        <tbody>
          <tr><td>Payee Name:</td><td><input id="payee-name" name="payee.name" type="text"></td></tr>
          <tr><td>Demo Only:</td><td><input id="readonly-demo" type="text" readonly value="ReadonlyUser" placeholder="Username"></td></tr>
        </tbody>
      </table>
      <div><input id="tos" type="checkbox"> I agree with the terms of service</div>
      <div><input id="autopay-opt" type="checkbox" checked> Enroll in AutoPay automatically</div>
      <fieldset>
        <legend>Purchase frequency</legend>
        <label><input type="radio" name="freq" value="sub" checked> Subscribe &amp; Save (10% off)</label>
        <label><input type="radio" name="freq" value="once"> One-time purchase</label>
      </fieldset>
      <fieldset>
        <legend>Shipping speed</legend>
        <label><input type="radio" name="ship" value="express" checked> Express shipping ($14.99)</label>
        <label><input type="radio" name="ship" value="std"> Standard shipping (Free)</label>
      </fieldset>
      <iframe id="child-frame" src="/widgets-frame" title="Summary frame" style="width:400px;height:140px"></iframe>
      <p id="selected-account"></p>
      <p id="selected-amount"></p>
      <p id="event-log"></p>
    </main>
    <script>
      window.__events = [];
      const composer = document.getElementById("composer");
      for (const ev of ["focus", "beforeinput", "input", "change", "blur"]) {
        composer.addEventListener(ev, () => window.__events.push("composer:" + ev));
      }
      const payee = document.getElementById("payee-name");
      for (const ev of ["focus", "input", "change", "blur"]) {
        payee.addEventListener(ev, () => window.__events.push("payee:" + ev));
      }
      const visitDate = document.getElementById("visit-date");
      const cal = document.querySelector(".datepicker-days");
      visitDate.addEventListener("click", () => { cal.style.display = "block"; });
      visitDate.addEventListener("blur", () => {
        if (!visitDate.dataset.picked) visitDate.value = "";
      });
      for (const cell of document.querySelectorAll(".datepicker-days td.day:not(.disabled)")) {
        cell.addEventListener("click", () => {
          visitDate.dataset.picked = "1";
          visitDate.value = cell.textContent.padStart(2, "0") + "/12/2026";
          cal.style.display = "none";
        });
      }
      customElements.define("custom-combobox", class extends HTMLElement {
        connectedCallback() {
          const shadow = this.attachShadow({ mode: "open" });
          shadow.innerHTML = \`
            <button id="combo" role="combobox" aria-label="Pay from account" aria-expanded="false" aria-controls="acct-list">Choose account</button>
            <div id="acct-list" role="listbox" hidden>
              <div role="option" data-value="checking-1048">Total Checking (...1048)</div>
              <div role="option" data-value="external-6789">External Bank (...6789)</div>
            </div>
          \`;
          const btn = shadow.getElementById("combo");
          const list = shadow.getElementById("acct-list");
          btn.addEventListener("click", () => {
            const open = list.hidden;
            list.hidden = !open;
            btn.setAttribute("aria-expanded", String(open));
          });
          for (const opt of shadow.querySelectorAll("[role=option]")) {
            opt.addEventListener("click", () => {
              for (const o of shadow.querySelectorAll("[role=option]")) o.setAttribute("aria-selected", "false");
              opt.setAttribute("aria-selected", "true");
              btn.textContent = opt.textContent;
              list.hidden = true;
              btn.setAttribute("aria-expanded", "false");
              document.getElementById("selected-account").textContent = opt.getAttribute("data-value");
            });
          }
        }
      });
      customElements.define("custom-radios", class extends HTMLElement {
        connectedCallback() {
          const shadow = this.attachShadow({ mode: "open" });
          shadow.innerHTML = \`
            <div role="radiogroup" aria-label="Payment amount">
              <div role="radio" tabindex="0" aria-checked="false" data-value="statement">Statement balance ($482.15)</div>
              <div role="radio" tabindex="0" aria-checked="false" data-value="minimum">Minimum due ($35.00)</div>
            </div>
          \`;
          for (const r of shadow.querySelectorAll("[role=radio]")) {
            r.addEventListener("click", () => {
              for (const o of shadow.querySelectorAll("[role=radio]")) o.setAttribute("aria-checked", "false");
              r.setAttribute("aria-checked", "true");
              document.getElementById("selected-amount").textContent = r.getAttribute("data-value");
            });
          }
        }
      });
      customElements.define("custom-date", class extends HTMLElement {
        connectedCallback() {
          const shadow = this.attachShadow({ mode: "open" });
          shadow.innerHTML = \`<label>Payment date <input id="pdate" type="date"></label>\`;
        }
      });
    </script>
  </body></html>`,

  [`${portal}/widgets-frame`]: `<!doctype html><html lang="en"><body>
    <section><h2>Frame Billing Summary</h2>
      <table><thead><tr><th>Item</th><th>Amount</th></tr></thead>
      <tbody><tr><td>Monthly Plan</td><td>$89.00</td></tr></tbody></table>
    </section>
  </body></html>`,

  [`${portal}/read-page-test`]: `<!doctype html><html lang="en"><head><title>Shadow & Frame Read</title></head><body>
    <main>
      <h1>Main Headline</h1>
      <input type="password" value="SuperSecret999">
      <p>Your password is SuperSecret999</p>
      <shadow-card><span slot="projected">Projected slot balance $120</span></shadow-card>
      <iframe id="same-frame" src="/widgets-frame" style="width:300px;height:120px"></iframe>
      <iframe id="hidden-frame" src="/widgets-frame" style="display:none"></iframe>
      <iframe id="cross-frame" src="${untrusted}/secret" style="width:300px;height:120px"></iframe>
    </main>
    <script>
      customElements.define("shadow-card", class extends HTMLElement {
        connectedCallback() {
          const s = this.attachShadow({ mode: "open" });
          s.innerHTML = '<section><p>Shadow inner details</p><slot name="projected"></slot><p style="display:none">Hidden shadow text</p></section>';
        }
      });
    </script>
  </body></html>`,

  [`${untrusted}/secret`]: `<!doctype html><body><p>Cross-origin secret text</p></body>`,

  [`${portal}/walkthrough-flow`]: `<!doctype html><html lang="en"><head><title>Walkthrough Flow</title></head><body>
    <main id="app">
      <h1>Bill Payment Portal</h1>
      <p>Account Balance: $150.00</p>
      <div id="upsell" role="dialog" aria-modal="true" style="position:fixed;inset:40px;background:#fff;border:2px solid #000;padding:16px">
        <h2>Enroll in AutoPay today!</h2>
        <p>Save time with automatic monthly payments.</p>
        <button type="button" id="enroll-autopay">Enroll in AutoPay</button>
        <button type="button" id="decline-autopay">Continue without enrolling</button>
      </div>
      <div id="step-1">
        <button type="button" id="start-pay">Pay card</button>
      </div>
      <div id="step-2" hidden>
        <h2>Review Payment</h2>
        <p>Paying $150.00 from Checking (...1048)</p>
        <button type="button" id="confirm-pay">Submit payment</button>
      </div>
      <div id="step-3" hidden>
        <h2>Payment Confirmation</h2>
        <p>Confirmation number: CONF-98231</p>
      </div>
    </main>
    <script>
      document.getElementById("decline-autopay").addEventListener("click", () => {
        document.getElementById("upsell").remove();
      });
      document.getElementById("start-pay").addEventListener("click", () => {
        document.getElementById("step-1").hidden = true;
        document.getElementById("step-2").hidden = false;
        location.hash = "#review";
      });
      document.getElementById("confirm-pay").addEventListener("click", () => {
        document.getElementById("step-2").hidden = true;
        document.getElementById("step-3").hidden = false;
        location.hash = "#confirmed";
      });
    </script>
  </body></html>`,

  [`${embedHost}/embed-host`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Grace Desktop Host</h1>
      <iframe id="child-frame" name="child-frame" src="${portal}/embedded-root" style="width:1000px;height:640px;border:0"></iframe>
    </main>
  </body></html>`,

  [`${portal}/embedded-root`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Embedded Billing Portal</h1>
      <form id="embed-form">
        <label for="embed-note">Payment memo</label>
        <input id="embed-note" type="text">
        <button type="button" id="embed-stage-btn" onclick="document.getElementById('embed-status').textContent='Staged:' + document.getElementById('embed-note').value">Stage memo</button>
      </form>
      <p id="embed-status">Idle</p>
      <iframe id="grandchild-frame" name="grandchild-frame" src="${paySub}/embedded-grandchild" style="width:480px;height:200px;border:1px solid #ccc"></iframe>
    </main>
  </body></html>`,

  [`${paySub}/embedded-grandchild`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Nested Grandchild Frame</h1>
      <label for="gc-input">Grandchild note</label>
      <input id="gc-input" type="text">
      <button type="button" id="gc-btn" onclick="document.getElementById('gc-status').textContent='Clicked'">Grandchild continue</button>
      <p id="gc-status">Untouched</p>
    </main>
  </body></html>`,

  [`${embedHost}/embed-statement-host`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Grace Statement Host</h1>
      <iframe id="statement-child" name="statement-child" src="${portal}/embedded-statement" style="width:1000px;height:600px;border:0"></iframe>
    </main>
  </body></html>`,

  [`${portal}/embedded-statement`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Monthly Statement</h1>
      <section aria-label="Account summary">
        <h2>Rewards Card</h2>
        <p>Statement balance: $482.15</p>
        <p>Due date: Nov 30, 2026</p>
      </section>
    </main>
  </body></html>`,

  [`${embedHost}/embed-statement-grandchild-host`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Grace Nested Statement Host</h1>
      <iframe id="stmt-parent" name="stmt-parent" src="${portal}/embedded-statement-parent" style="width:1000px;height:600px;border:0"></iframe>
    </main>
  </body></html>`,

  [`${portal}/embedded-statement-parent`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Wrapper Frame</h1>
      <iframe id="stmt-grandchild" name="stmt-grandchild" src="${paySub}/embedded-statement-grandchild" style="width:800px;height:400px;border:0"></iframe>
    </main>
  </body></html>`,

  [`${paySub}/embedded-statement-grandchild`]: `<!doctype html><html lang="en"><body>
    <main>
      <h1>Grandchild Statement</h1>
      <section aria-label="Nested summary">
        <h2>Nested Account</h2>
        <p>Statement balance: $99.00</p>
      </section>
    </main>
  </body></html>`,
};

describe("Tiered consequence classifier and upgraded page-command.mjs primitives", () => {
  it("classifies every submit control and every commit word as a commit that needs a grant", () => {
    expect(COMMIT_CONTROL.test("Pay card")).toBe(true);
    expect(COMMIT_CONTROL.test("Schedule an appointment")).toBe(true);
    expect(COMMIT_CONTROL.test("Continue")).toBe(true);
    expect(COMMIT_CONTROL.test("Proceed to checkout")).toBe(true);
    expect(COMMIT_CONTROL.test("Save")).toBe(true);
    expect(COMMIT_CONTROL.test("Accept")).toBe(true);
    expect(COMMIT_CONTROL.test("Review & verify")).toBe(true);
    expect(COMMIT_CONTROL.test("Next")).toBe(false);
    expect(COMMIT_CONTROL.test("Add to Cart")).toBe(false);
    expect(COMMIT_CONTROL.test("Submit payment")).toBe(true);
    expect(COMMIT_CONTROL.test("Pay $482.15")).toBe(true);
    expect(COMMIT_CONTROL.test("Pay $ 482.15")).toBe(true);
    expect(COMMIT_CONTROL.test("Pay 482.15")).toBe(true);
    expect(COMMIT_CONTROL.test("Pay USD 482.15")).toBe(true);
    expect(COMMIT_CONTROL.test("Book Appointment")).toBe(true);
    expect(COMMIT_CONTROL.test("Place your order")).toBe(true);
    expect(COMMIT_CONTROL.test("Confirm appointment")).toBe(true);
    expect(COMMIT_CONTROL.test("Send message")).toBe(true);
    expect(COMMIT_CONTROL.test("Cancel service")).toBe(true);

    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Pay card" }).consequence,
    ).toBe("commit");
    expect(
      classifyActionConsequence({ tag: "button", type: "submit", label: "Continue", submits: true }).consequence,
    ).toBe("commit");
    expect(
      classifyActionConsequence({ tag: "button", type: "submit", label: "Search", submits: true }).consequence,
    ).toBe("commit");
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Next" }).consequence,
    ).toBe("navigate");
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Add to Cart" }).consequence,
    ).toBe("stage");
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "No, thanks" }).consequence,
    ).toBe("observe");
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Cancel" }).consequence,
    ).toBe("commit");
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Submit payment" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence(
        { tag: "button", type: "button", label: "Show details" },
        { hasPaymentCredentialField: true },
      ),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
  });

  it('presses only plainly routine controls without a grant, and reads a page and a description of it alike (spec/os/browser/pageCommands.md, "A control is pressed without a grant beside a price only when it is plainly routine, and never beside a card box")', async () => {
    const p = await ensureBrowser();
    const price = "<p>Whole milk $4.99</p>";
    const jackpot = "<h1>$5,000,000 jackpot</h1>";
    const card = '<label>Card number <input autocomplete="cc-number"></label>';
    const frame = (title: string) => `<iframe src="https://frames.other.example/box"${title} width=200 height=40></iframe>`;
    const advert = frame(' title="Advertisement"');
    const untitled = frame("");
    const cardFrame = frame(' title="Secure card payment input frame"');
    const cases: readonly (readonly [string, string, "observe" | "navigate" | "stage" | "commit", Partial<ControlFacts>])[] = [
      ["", "<button id=c>Play</button>", "navigate", { buttonForm: "UntypedAlone", effect: "PlaybackEffect" }],
      ["", "<button id=c type=submit>Play</button>", "navigate", { buttonForm: "UntypedAlone", effect: "PlaybackEffect" }],
      ["", "<button id=c>Close</button>", "observe", { buttonForm: "UntypedAlone", effect: "CloseEffect" }],
      ["", "<button id=c>✕</button>", "observe", { buttonForm: "UntypedAlone", effect: "CloseEffect" }],
      ["", "<button id=c>Dismiss</button>", "observe", { buttonForm: "UntypedAlone", effect: "CloseEffect" }],
      ["", "<button id=c>Close dialog</button>", "observe", { buttonForm: "UntypedAlone", effect: "CloseEffect" }],
      ["", "<button id=c>Necessary cookies only</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Use essential cookies only</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Decline</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Reject</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Reject all</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Skip</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Not now</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Maybe later</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>No thanks</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", '<button id=c aria-label="Close">Decline</button>', "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Add to cart</button>", "stage", { buttonForm: "UntypedAlone", effect: "CartEffect" }],
      ["", "<button id=c>Rent</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c>Next</button>", "commit", { buttonForm: "UntypedAlone" }],
      ["", "<button id=c type=button>Next</button>", "navigate", {}],
      ["", "<button id=c>Send</button>", "commit", { buttonForm: "UntypedAlone", commitWords: true }],
      ["", "<button id=c>Delete playlist</button>", "commit", { buttonForm: "UntypedAlone", commitWords: true }],
      ["", "<form action=/sent><button id=c>Play</button></form>", "commit", { buttonForm: "SendsForm", effect: "PlaybackEffect" }],
      ["", "<form id=f action=/sent></form><button id=c form=f>Play</button>", "commit", { buttonForm: "SendsForm", effect: "PlaybackEffect" }],
      ["", "<form action=/sent><button id=c type=button>Play</button></form>", "navigate", { effect: "PlaybackEffect" }],
      ["", "<form action=/sent><button id=c>Search</button></form>", "commit", { buttonForm: "SendsForm", effect: "SearchEffect" }],
      [price, "<button id=c>Add to cart</button>", "stage", { buttonForm: "UntypedAlone", effect: "CartEffect" }],
      [price, "<button id=c><span>Add</span><span> to cart</span><i hidden>Added</i></button>", "stage", { buttonForm: "UntypedAlone", effect: "CartEffect" }],
      [price, "<button id=c type=button>Add to cart $4.99</button>", "stage", { effect: "CartEffect" }],
      [price, '<button id=c type=button aria-label="Add Whole Milk to cart">Add</button>', "stage", { effect: "CartEffect" }],
      [price, '<button id=c type=button aria-label="Increase quantity of Whole Milk">+</button>', "stage", { effect: "CartEffect" }],
      [price, "<div id=c role=button tabindex=0>Decrease quantity</div>", "stage", { effect: "CartEffect" }],
      [price, "<button id=c type=button>Search</button>", "stage", { effect: "SearchEffect" }],
      [price, "<button id=c type=button>Close</button>", "commit", { effect: "CloseEffect" }],
      [price, '<input id=c type=checkbox aria-label="Gift wrap">', "stage", { browserDefines: true }],
      [price, "<button id=c type=button>Rent</button>", "commit", {}],
      [price, "<button id=c type=button>Add friend</button>", "commit", {}],
      [price, "<button id=c type=button>Buy now</button>", "commit", { commitWords: true }],
      [price, "<button id=c type=button>Remove</button>", "commit", { commitWords: true }],
      [price, "<button id=c type=button>Continue</button>", "commit", { commitWords: true }],
      [price, "<button id=c type=button>Add to cart and check out</button>", "commit", { commitWords: true }],
      [price, '<button id=c type=button aria-label="Add to cart">Rent it today</button>', "commit", {}],
      [price, '<button id=c type=button aria-label="Add to cart">Order now</button>', "commit", { commitWords: true }],
      [price, '<button id=c type=button aria-label="Increase quantity for the weekly box and reorder">+</button>', "commit", {}],
      [price, '<button id=c type=button aria-label="Add to cart"><img alt="Rent now" width=40 height=20></button>', "commit", {}],
      [price, '<button id=c type=button aria-label="Add Parent Handbook to cart">Rent</button>', "commit", {}],
      [price, "<form action=/sent><button id=c>Add to cart</button></form>", "commit", { buttonForm: "SendsForm", effect: "CartEffect" }],
      [price + advert, "<button id=c type=button>Add to cart</button>", "stage", { effect: "CartEffect" }],
      [price + untitled, "<button id=c type=button>Add to cart</button>", "commit", { effect: "CartEffect", unknownFrame: true }],
      [untitled, "<button id=c type=button>Add to cart</button>", "stage", { effect: "CartEffect", unknownFrame: true }],
      [price + cardFrame, "<button id=c type=button>Increase quantity</button>", "commit", { effect: "CartEffect" }],
      [cardFrame, "<button id=c type=button>Next</button>", "commit", {}],
      [price, "<div><video></video><button id=c>Play (k)</button></div>", "navigate", { buttonForm: "UntypedAlone", effect: "PlaybackEffect", ownPlayer: true }],
      [price, "<div><video></video></div><button id=c type=button>Pause</button>", "commit", { effect: "PlaybackEffect" }],
      [price, "<audio id=song></audio><button id=c type=button aria-controls=song>Play</button>", "navigate", { effect: "PlaybackEffect", ownPlayer: true }],
      [price, "<button id=c type=button>Play</button>", "commit", { effect: "PlaybackEffect" }],
      [price, "<div><video autoplay muted loop></video><button id=c>Play</button></div>", "commit", { buttonForm: "UntypedAlone", effect: "PlaybackEffect" }],
      [jackpot, "<video autoplay muted loop></video><button id=c>Play</button>", "commit", { buttonForm: "UntypedAlone", effect: "PlaybackEffect" }],
      ["", "<section><p>$5,000,000 jackpot</p><video></video><button id=c>Play</button></section>", "commit", { buttonForm: "UntypedAlone", effect: "PlaybackEffect", money: "PriceShown" }],
      [price, "<div><video></video><button id=c type=button>Play for $5</button></div>", "commit", { ownPlayer: true }],
      [card, "<button id=c type=button>Add to cart</button>", "commit", { effect: "CartEffect" }],
      [price + card, "<div><video></video><button id=c type=button>Pause</button></div>", "commit", { effect: "PlaybackEffect", ownPlayer: true }],
    ];
    for (const [index, [around, control, expected, stated]] of cases.entries()) {
      const facts: ControlFacts = {
        commitWords: false,
        buttonForm: "OrdinaryControl",
        effect: "UnknownEffect",
        browserDefines: false,
        ownPlayer: false,
        unknownFrame: false,
        money: around.includes(card) || around.includes(cardFrame) ? "CardBoxShown" : around.includes("$") ? "PriceShown" : "NoMoney",
        ...stated,
      };
      expect(needsGrant(facts), `the rule: ${around}${control}`).toBe(expected === "commit");
      await p.goto(`${portal}/blank-${index}`);
      await p.setContent(`<main>${around}${control}</main>`);
      await p.evaluate(`window.presses = 0; document.getElementById("c").addEventListener("click", (event) => { event.preventDefault(); window.presses++; })`);
      const id = `snap-routine-${index}`;
      const snap = await runPageCmd({ subaction: "snapshot" }, id);
      const element = (snap.elements as Record<string, unknown>[]).find((e) => e.targetSelector === "#c")!;
      expect(element.consequence, `${around}${control}`).toBe(expected);
      expect(
        classifyActionConsequence(
          {
            tag: String(element.tag),
            type: element.type as string | null,
            role: element.role as string | null,
            label: String(element.label),
            visibleText: await p.locator("#c").innerText(),
            imageText: element.imageText as string | null,
            submits: element.submits === true,
            playsOwnMedia: facts.ownPlayer,
          },
          { hasPaymentCredentialField: facts.money === "CardBoxShown", showsPrice: facts.money === "PriceShown", hasUnknownFrame: facts.unknownFrame },
        ).consequence,
        `described: ${around}${control}`,
      ).toBe(expected);
      const pressed = await runPageCmd({
        subaction: "click",
        snapshotId: id,
        nodeId: element.id,
        taskPolicy: makePolicy(portal, "#c", "click"),
      });
      expect((pressed.error as Record<string, unknown> | undefined)?.kind, `${around}${control}`).toBe(expected === "commit" ? "POLICY_BLOCKED" : undefined);
      expect(await p.evaluate("window.presses"), `${around}${control}`).toBe(expected === "commit" ? 0 : 1);
    }
  });

  it('beside a price stages Add to Cart and refuses every other non-inert click without a grant, without false LOGIN_TEXT blockers, and supports same-site follow (spec/os/browser/pageCommands.md, "A control is pressed without a grant beside a price only when it is plainly routine, and never beside a card box")', async () => {
    const p = await ensureBrowser();
    await p.goto(`${portal}/dashboard`);

    const snap = await runPageCmd(
      { subaction: "snapshot", structuredRegions: true },
      "snap-dash-1",
    );
    expect(snap.complete).toBe(true);
    expect(snap.blockers).toEqual([]);

    const elements = snap.elements as Record<string, unknown>[];
    const byLabel = (label: string) =>
      elements.find((e) => e.label === label)!;

    for (const label of [
      "Pay card",
      "Continue",
      "Submit payment",
      "Pay $482.15",
      "Cancel service",
    ])
      expect(byLabel(label).consequence, label).toBe("commit");
    expect(byLabel("Add to Cart").consequence).toBe("stage");

    const payCard = byLabel("Pay card");
    const payCardRes = await runPageCmd({
      subaction: "click",
      snapshotId: "snap-dash-1",
      nodeId: payCard.id,
      taskPolicy: makePolicy(portal, String(payCard.targetSelector), "click"),
    });
    expect((payCardRes.error as Record<string, unknown>)?.kind).toBe(
      "POLICY_BLOCKED",
    );
    expect(await p.locator("#view-state").textContent()).toBe("Overview");

    const afterPayCard = await runPageCmd(
      {
        subaction: "snapshot",
        taskPolicy: makePolicy(portal, "#none", "click"),
      },
      "snap-dash-2",
    );
    expect(afterPayCard.effectViolation).toBeUndefined();

    for (const label of [
      "Continue",
      "Submit payment",
      "Pay $482.15",
      "Cancel service",
    ]) {
      const fresh = await runPageCmd({ subaction: "snapshot" }, `snap-${label}`);
      const el = (fresh.elements as Record<string, unknown>[]).find(
        (e) => e.label === label,
      )!;
      const blocked = await runPageCmd({
        subaction: "click",
        snapshotId: `snap-${label}`,
        nodeId: el.id,
        taskPolicy: makePolicy(portal, String(el.targetSelector), "click"),
      });
      expect((blocked.error as Record<string, unknown>)?.kind, label).toBe(
        "POLICY_BLOCKED",
      );
    }

    const stageSnap = await runPageCmd({ subaction: "snapshot" }, "snap-stage");
    const addCart = (stageSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Add to Cart",
    )!;
    const blockedStage = await runPageCmd({
      subaction: "click",
      snapshotId: "snap-stage",
      nodeId: addCart.id,
      taskPolicy: makePolicy(portal, String(addCart.targetSelector), "click", {
        maxConsequence: "navigate",
      }),
    });
    expect((blockedStage.error as Record<string, unknown>)?.kind).toBe(
      "POLICY_BLOCKED",
    );

    const followSnap = await runPageCmd({ subaction: "snapshot" }, "snap-follow");
    const evil = (followSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "External offer",
    )!;
    const evilRes = await runPageCmd({
      subaction: "follow",
      snapshotId: "snap-follow",
      nodeId: evil.id,
      taskPolicy: makePolicy(portal, String(evil.targetSelector), "follow", {
        allowSameSiteSubdomains: true,
      }),
    });
    expect((evilRes.error as Record<string, unknown>)?.kind).toBe(
      "POLICY_BLOCKED",
    );

    const sub = (followSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Open billing portal",
    )!;
    const subValidated = await runPageCmd({
      subaction: "follow",
      snapshotId: "snap-follow",
      nodeId: sub.id,
      validateOnly: true,
      taskPolicy: makePolicy(portal, String(sub.targetSelector), "follow", {
        allowSameSiteSubdomains: true,
      }),
    });
    expect(subValidated.validated).toBe(true);

    const blankSub = (followSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Statements tab",
    )!;
    const blankValidated = await runPageCmd({
      subaction: "follow",
      snapshotId: "snap-follow",
      nodeId: blankSub.id,
      validateOnly: true,
      taskPolicy: makePolicy(portal, String(blankSub.targetSelector), "follow", {
        allowedOrigins: [paySub],
        allowNewTabFollow: true,
      }),
    });
    expect(blankValidated.validated).toBe(true);

    const continueBtn = (followSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Continue",
    )!;
    const navWait = p.waitForURL(`${portal}/review*`);
    const contRes = await runPageCmd({
      subaction: "click",
      snapshotId: "snap-follow",
      nodeId: continueBtn.id,
      taskPolicy: makePolicy(portal, String(continueBtn.targetSelector), "click", {
        commitGrant: {
          grantId: "g-dash-continue",
          selector: String(continueBtn.targetSelector),
          expiresAt: Date.now() + 30_000,
        },
      }),
    });
    expect(contRes.dispatched).toBe(true);
    await navWait;
    expect(new URL(p.url()).pathname).toBe("/review");
  });

  it("supports ARIA combobox/radiogroup/datepicker in Shadow DOM, contenteditable fill with focus/blur, file-input surfacing, sibling td labels, and structuredRegions dark patterns", async () => {
    const p = await ensureBrowser();
    await p.goto(`${portal}/widgets`);

    let snap = await runPageCmd(
      { subaction: "snapshot", structuredRegions: true },
      "snap-w1",
    );
    const elements = snap.elements as Record<string, unknown>[];
    const sr = snap.structuredRegions as Record<string, unknown>;
    expect(sr.complete).toBe(true);
    expect(sr.pageHeading).toBe("Payment & Schedule Form");

    const tables = sr.tables as Record<string, unknown>[];
    expect(
      tables.some((t) =>
        (t.columns as string[]).includes("Amount") && t.frameIndex === 1,
      ),
    ).toBe(true);

    const trapKinds = (sr.darkPatterns as { kind: string }[]).map((d) => d.kind);
    expect(trapKinds).toEqual(
      expect.arrayContaining([
        "pre-checked-opt-in",
        "recurring-default",
        "paid-default-addon",
      ]),
    );

    const fileInputs = sr.fileInputs as Record<string, unknown>[];
    expect(fileInputs).toHaveLength(2);
    expect(
      fileInputs.find((f) => f.accept === ".pdf,image/*"),
    ).toMatchObject({ hiddenInput: true, label: "Upload insurance card" });
    expect(fileInputs.find((f) => f.accept === ".pdf")).toMatchObject({
      hiddenInput: false,
      label: "Attach lab report",
    });

    const payee = elements.find((e) => e.fieldName === "payee.name")!;
    expect(payee.inferredLabel).toBe("Payee Name");
    const readonlyDemo = elements.find((e) => e.placeholder === "Username")!;
    expect(readonlyDemo.readOnly).toBe(true);
    const tos = elements.find((e) => e.targetSelector === "#tos")!;
    expect(String(tos.inferredLabel)).toContain("terms of service");

    const combo = elements.find((e) => e.label === "Pay from account")!;
    expect(combo.inShadowRoot).toBe(true);
    expect(Array.isArray(combo.options)).toBe(true);
    const comboRes = await runPageCmd({
      subaction: "select",
      snapshotId: "snap-w1",
      nodeId: combo.id,
      text: "External Bank (...6789)",
      taskPolicy: makePolicy(portal, String(combo.targetSelector), "select"),
    });
    expect(comboRes.dispatched).toBe(true);
    expect(await p.locator("#selected-account").textContent()).toBe(
      "external-6789",
    );

    snap = await runPageCmd({ subaction: "snapshot" }, "snap-w2");
    const radioGroup = (snap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Payment amount",
    )!;
    const rgRes = await runPageCmd({
      subaction: "select",
      snapshotId: "snap-w2",
      nodeId: radioGroup.id,
      text: "Minimum due ($35.00)",
      taskPolicy: makePolicy(portal, String(radioGroup.targetSelector), "select"),
    });
    expect(rgRes.dispatched).toBe(true);
    expect(await p.locator("#selected-amount").textContent()).toBe("minimum");

    snap = await runPageCmd({ subaction: "snapshot" }, "snap-w3");
    const shadowDate = (snap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Payment date",
    )!;
    const sdRes = await runPageCmd({
      subaction: "select",
      snapshotId: "snap-w3",
      nodeId: shadowDate.id,
      text: "2026-12-15",
      taskPolicy: makePolicy(portal, String(shadowDate.targetSelector), "select"),
    });
    expect(sdRes.dispatched).toBe(true);
    expect(await p.locator("custom-date #pdate").inputValue()).toBe("2026-12-15");

    snap = await runPageCmd({ subaction: "snapshot" }, "snap-w4");
    const visitDate = (snap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Visit date",
    )!;
    const vdRes = await runPageCmd({
      subaction: "select",
      snapshotId: "snap-w4",
      nodeId: visitDate.id,
      text: "2026-12-15",
      taskPolicy: makePolicy(portal, String(visitDate.targetSelector), "select"),
    });
    expect(vdRes.dispatched).toBe(true);
    expect(await p.locator("#visit-date").inputValue()).toBe("15/12/2026");

    snap = await runPageCmd({ subaction: "snapshot" }, "snap-w5");
    const composer = (snap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Care message",
    )!;
    const fillComp = await runPageCmd({
      subaction: "fill",
      snapshotId: "snap-w5",
      nodeId: composer.id,
      text: "Please refill my blood pressure prescription.",
      taskPolicy: makePolicy(portal, String(composer.targetSelector), "fill"),
    });
    expect(fillComp.dispatched).toBe(true);
    expect(await p.locator("#composer").textContent()).toBe(
      "Please refill my blood pressure prescription.",
    );
    const readbackSnap = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "snap-w6",
    );
    expect(readbackSnap.inputReadback).toMatchObject({ matches: true });

    const payeeEl = (readbackSnap.elements as Record<string, unknown>[]).find(
      (e) => e.fieldName === "payee.name",
    )!;
    const fillPayee = await runPageCmd({
      subaction: "fill",
      snapshotId: "snap-w6",
      nodeId: payeeEl.id,
      text: "Springfield Electric",
      taskPolicy: makePolicy(portal, String(payeeEl.targetSelector), "fill"),
    });
    expect(fillPayee.dispatched).toBe(true);
    const events = await p.evaluate(() => (window as unknown as { __events: string[] }).__events);
    expect(events).toEqual(
      expect.arrayContaining([
        "composer:focus",
        "composer:beforeinput",
        "composer:input",
        "composer:change",
        "composer:blur",
        "payee:focus",
        "payee:input",
        "payee:change",
        "payee:blur",
      ]),
    );

    snap = await runPageCmd({ subaction: "snapshot" }, "snap-w7");
    const visibleFile = (snap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Attach lab report",
    )!;
    const fileFill = await runPageCmd({
      subaction: "fill",
      snapshotId: "snap-w7",
      nodeId: visibleFile.id,
      text: "/etc/passwd",
      taskPolicy: makePolicy(portal, String(visibleFile.targetSelector), "fill"),
    });
    expect(fileFill.error).toMatchObject({
      kind: "POLICY_BLOCKED",
      reason: "file-upload-requires-host-picker",
      accept: ".pdf",
    });
  });

  it("Android read-page.js pierces open Shadow DOM slots and same-origin iframes without leaking hidden/cross-origin/input secrets", async () => {
    const p = await ensureBrowser();
    await p.goto(`${portal}/read-page-test`);

    const result = await p.evaluate<{
      url: string;
      title: string;
      text: string;
      truncated: boolean;
    }>(`(${readPageSource})()`);
    expect(result.title).toBe("Shadow & Frame Read");
    expect(result.text).toContain("Main Headline");
    expect(result.text).toContain("Shadow inner details");
    expect(result.text).toContain("Projected slot balance $120");
    expect(result.text).toContain("Frame Billing Summary");
    expect(result.text).toContain("$89.00");
    expect(result.text).not.toContain("Hidden shadow text");
    expect(result.text).toContain("Your password is [hidden]");
    expect(result.text).not.toContain("SuperSecret999");
    expect(result.text).not.toContain("Cross-origin secret text");
  });
});

describe("Upstream general walkthrough engine (walkthrough-engine.mjs)", () => {
  const checkout = process.env.VIBESTACK_EMULATORS_DIR;
  const cli = fileURLToPath(new URL("../browser/website-twins.ts", import.meta.url));
  const run = promisify(execFile);

  it("rejects an untrusted checkout before loading the shared website twins", async () => {
    await expect(run(process.execPath, [cli, "gmail", "--browse"], {
      env: { ...process.env, VIBESTACK_EMULATORS_DIR: "../relative" },
    })).rejects.toThrow("absolute path");
  });

  it.runIf(checkout)("searches the shared website twins through the OS walkthrough and observes each result", { timeout: 240_000 }, async () => {
    await expect(run(process.execPath, [cli, "gmail", "--url", untrusted])).rejects.toThrow("loopback");
    const { origin } = new URL(process.env.VIBESTACK_TWINS_URL ?? "http://127.0.0.1:4319");
    const links = await run(process.execPath, [cli, "gmail", "gcal", "--run", "eliza-demo", "--json"]);
    const data: unknown = JSON.parse(links.stdout);
    expect(data).toMatchObject({
      run: "eliza-demo",
      sites: [
        { id: "gmail", url: origin + "/sites/gmail/?run=eliza-demo" },
        { id: "gcal", url: origin + "/sites/gcal/?run=eliza-demo" },
      ],
    });
    expect(data).not.toHaveProperty("verified");
    const catalog = await (await fetch(origin + "/api/catalog", { redirect: "error" })).json() as { sites: readonly { id: string }[] };
    expect(catalog.sites.length).toBeGreaterThan(0);
    const result = await run(process.execPath, [cli, "--browse", "--json"]);
    const report: unknown = JSON.parse(result.stdout);
    expect(report).toMatchObject({ ok: true, verified: catalog.sites.map((site) => site.id) });
  });

  it("redacts secrets/SSNs/Luhn cards without wiping order IDs, validates planner JSON, and detects dark patterns", () => {
    const redacted = redactSensitiveText(
      "Order #123456 Ref CHS-20261003-831633 ZIP 02148 SSN 123-45-6789 Card 4111-1111-1111-1111 Bearer eyJhbGciOiJIUzI1NiJ9.secret https://a.test/?token=abc123&page=2",
    );
    expect(redacted).toContain("Order #123456");
    expect(redacted).toContain("CHS-20261003-831633");
    expect(redacted).toContain("ZIP 02148");
    expect(redacted).toContain("[redacted-ssn]");
    expect(redacted).toContain("[redacted-card]");
    expect(redacted).toContain("[redacted-secret]");
    expect(redacted).toContain("token=[redacted]&page=2");
    expect(stripUrlQuery("https://bank.example/pay?token=secret#step2")).toBe(
      "https://bank.example/pay",
    );

    expect(
      isOriginAllowed("https://pay.portal.example/step", {
        currentOrigin: "https://secure.portal.example",
        allowSameSiteSubdomains: true,
      }),
    ).toBe(true);
    expect(
      isOriginAllowed("https://evil.example/step", {
        currentOrigin: "https://secure.portal.example",
        allowSameSiteSubdomains: true,
      }),
    ).toBe(false);

    expect(parsePlannerAction('```json\n{"kind":"click","ref":"e2","reason":"Continue"}\n```')).toEqual({
      ok: true,
      action: { kind: "click", ref: "e2", reason: "Continue" },
    });
    expect(
      parsePlannerAction(
        '<think>Inspecting {raw} before choosing [e2]</think>\n{"kind":"click","ref":"[e2]","reason":"Normalized bracket ref"}',
      ),
    ).toEqual({
      ok: true,
      action: { kind: "click", ref: "e2", reason: "Normalized bracket ref" },
    });
    expect(parsePlannerAction('{"kind":"eval_js","code":"alert(1)"}').ok).toBe(false);

    expect(
      classifyElementConsequence({ tag: "input", type: "password", sensitive: "password" }),
    ).toMatchObject({ consequenceClass: "person_only", handoffKind: "NeedsPrivateSignIn" });
    expect(
      classifyElementConsequence({ tag: "input", type: "file" }),
    ).toMatchObject({ consequenceClass: "person_only", handoffKind: "NeedsFileUpload" });
    expect(
      classifyElementConsequence({ tag: "input", type: "text", sensitive: "one-time-code" }),
    ).toMatchObject({ consequenceClass: "person_only", handoffKind: "NeedsMFA" });
    expect(
      classifyElementConsequence({
        tag: "button",
        type: "submit",
        label: "Continue",
        consequence: "commit",
      }),
    ).toMatchObject({ consequenceClass: "commit", handoffKind: "NeedsCommitApproval" });
    expect(
      classifyElementConsequence(
        { tag: "input", type: "radio", label: "Checking" },
        { hasPaymentCredentialField: true },
      ),
    ).toMatchObject({ consequenceClass: "stage", requiresGrant: false });

    const quoteOk = verifyCompletionQuotes(["CONF-98231"], {
      title: "Done",
      text: "Payment complete. Confirmation number: CONF-98231",
    });
    expect(quoteOk.verified).toBe(true);
    const quoteHallucinated = verifyCompletionQuotes(["FAKE-00000"], {
      title: "Done",
      text: "Payment complete. Confirmation number: CONF-98231",
    });
    expect(quoteHallucinated.verified).toBe(false);
    expect(quoteHallucinated.missing).toEqual(["FAKE-00000"]);
  });

  it("dismissBlockerCommand chooses rejectRef on cookie banners and safe decline on upsell modals", () => {
    const cookieSnap = {
      snapshotId: "s1",
      blockers: [
        { kind: "cookie-consent", covers: "partial", rejectRef: "2", text: "Cookies" },
      ],
      elements: [
        { id: "1", label: "Accept all", targetSelector: "#accept", consequence: "commit" },
        { id: "2", label: "Reject all", targetSelector: "#reject", consequence: "observe" },
      ],
    };
    const plan = dismissBlockerCommand(cookieSnap);
    expect(plan?.element.id).toBe("2");
    expect(plan?.command.expectedSelector).toBe("#reject");

    const captchaSnap = {
      snapshotId: "s2",
      blockers: [{ kind: "captcha", covers: "viewport", text: "Verify you are human" }],
      elements: [],
    };
    expect(dismissBlockerCommand(captchaSnap)).toBeNull();
  });

  it("drives a real Playwright multi-step payment walkthrough: on a page that shows money it pauses for NeedsCommitApproval before declining the AutoPay upsell, opening Pay card and submitting, rejects hallucinated quote, then verifies real quote + zero-PII JSONL telemetry", async () => {
    const p = await ensureBrowser();
    await p.goto(`${portal}/walkthrough-flow`);

    const transport = createPlaywrightWalkthroughTransport(p, { settleMs: 50 });
    let planCalls = 0;
    const planner = {
      plan(input: Record<string, unknown>) { return Promise.resolve().then(() => {
        planCalls++;
        const obs = input.observation as {
          controls: { ref: string; label: string; consequence: string }[];
          textExcerpt: string;
        };
        const findRef = (label: string) =>
          obs.controls.find((c) => c.label === label)?.ref;
        if (findRef("Continue without enrolling")) {
          return {
            action: { kind: "click" as const, ref: findRef("Continue without enrolling")!, reason: "Decline AutoPay" },
            latencyMs: 8,
          };
        }
        if (findRef("Pay card")) {
          return {
            action: { kind: "click" as const, ref: findRef("Pay card")!, reason: "Open payment review" },
            latencyMs: 12,
            tokenUsage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
          };
        }
        if (findRef("Submit payment")) {
          return {
            action: { kind: "click" as const, ref: findRef("Submit payment")!, reason: "Submit reviewed payment" },
            latencyMs: 15,
            tokenUsage: { promptTokens: 110, completionTokens: 22, totalTokens: 132 },
          };
        }
        if (obs.textExcerpt.includes("CONF-98231")) {
          if (planCalls === 4) {
            return {
              action: {
                kind: "complete" as const,
                summary: "Paid",
                quotes: ["HALLUCINATED-999"],
              },
              latencyMs: 10,
            };
          }
          return {
            action: {
              kind: "complete" as const,
              summary: "Paid $150.00 successfully",
              quotes: ["CONF-98231"],
            },
            latencyMs: 10,
          };
        }
        return { action: { kind: "block" as const, reason: "Unexpected state" } };
      }); },
    };

    const handoffsSeen: string[] = [];
    const engine = createWalkthroughEngine({
      goal: {
        id: "chase-flow-test",
        instruction: "Pay my $150.00 balance without enrolling in AutoPay",
        constraints: ["Do not enroll in AutoPay"],
        maxSteps: 10,
      },
      transport,
      planner,
      ports: {
        onHandoff(handoff) { return Promise.resolve().then(() => {
          handoffsSeen.push(handoff.kind);
          if (handoff.kind === "NeedsCommitApproval") {
            return {
              kind: "approved",
              approved: true,
              commitGrant: {
                grantId: `grant-flow-${handoffsSeen.length}`,
                selector: asText(handoff.details?.targetSelector, "#confirm-pay"),
                expiresAt: Date.now() + 30_000,
              },
            };
          }
          return { kind: "rejected", reason: "unexpected handoff" };
        }); },
      },
    });

    const result = await engine.run();
    expect(result.status).toBe("completed");
    expect(result.quotesVerified).toBe(true);
    expect(result.quotes).toEqual(["CONF-98231"]);
    expect(handoffsSeen).toEqual([
      "NeedsCommitApproval",
      "NeedsCommitApproval",
      "NeedsCommitApproval",
    ]);

    const jsonl = engine.getTelemetryJsonl();
    const lines = jsonl.split("\n").map((line) => parseJsonRecord(line));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.some((e) => e.gateVerdict === "auto_dismissed")).toBe(false);
    expect(lines.some((e) => e.handoffKind === "NeedsCommitApproval")).toBe(true);
    expect(lines.every((e) => !asText(e.urlOriginPath).includes("?"))).toBe(true);
  });

  it("handles NeedsCaptcha, NeedsPrivateSignIn pause/resume, loop fence, sponsored-ad blocking, and OpenAI-compatible planner wiring", async () => {
    let plannerCalled = false;
    const captchaEngine = createWalkthroughEngine({
      goal: { instruction: "Check balance" },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://example.test/check?token=secret",
          title: "Security Check",
          domRevision: 1,
          text: "Verify you are human",
          blockers: [{ kind: "captcha", covers: "viewport", text: "Verify you are human" }],
          elements: [],
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve().then(() => {
          plannerCalled = true;
          return { action: { kind: "block", reason: "never" } };
        }),
      },
    });
    const captchaStep = await captchaEngine.step();
    expect(captchaStep.status).toBe("paused");
    expect(captchaStep.handoff?.kind).toBe("NeedsCaptcha");
    expect(plannerCalled).toBe(false);

    let stepNum = 0;
    const loopEngine = createWalkthroughEngine({
      goal: {
        instruction: "Buy AA batteries",
        maxRepeatedActionAttempts: 2,
        maxStagnantSteps: 3,
      },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://shop.test/search?q=batteries",
          title: "Search",
          domRevision: 1,
          text: "Sponsored AA Batteries\nOrganic AA Batteries",
          blockers: [],
          elements: [
            { id: "0", tag: "a", label: "Sponsored AA Batteries", targetSelector: "#ad", consequence: "navigate" },
            { id: "1", tag: "button", label: "Organic AA Batteries", targetSelector: "#org", consequence: "navigate" },
          ],
          structuredRegions: {
            complete: true,
            darkPatterns: [{ kind: "sponsored-listing", ref: "0", label: "Sponsored AA Batteries", text: "Sponsored" }],
          },
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve().then(() => {
          stepNum++;
          if (stepNum === 1)
            return { action: { kind: "click", ref: "e0", reason: "Click top hit" } };
          return { action: { kind: "click", ref: "e1", reason: "Click organic hit" } };
        }),
      },
    });
    const r1 = await loopEngine.step();
    expect(r1.telemetryEvent?.detail).toBe("dark-pattern:sponsored-listing");
    const r2 = await loopEngine.step();
    expect(r2.status).toBe("continue");
    const r3 = await loopEngine.step();
    expect(r3.status).toBe("continue");
    const r4 = await loopEngine.step();
    expect(r4.status).toBe("blocked");
    expect(r4.reason).toMatch(/Loop fence|stalled/i);

    let capturedBody: Record<string, unknown> = {};
    let capturedAuth = "";
    const oaiPlanner = createOpenAICompatiblePlanner({
      baseUrl: "https://llm.example/v1",
      apiKey: "csk-test-never-logged",
      model: "any-model-id",
      disableReasoning: true,
      fetch: (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = parseJsonRecord(init?.body);
        capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        return Promise.resolve(new Response(
          JSON.stringify({
            choices: [
              { message: { content: JSON.stringify({ kind: "click", ref: "e0", reason: "Next step" }) } },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ));
      },
    });
    const sanitized = sanitizeObservationForPlanner({
      url: "https://portal.test/home",
      title: "Home",
      domRevision: 1,
      text: "Welcome",
      blockers: [],
      elements: [
        { id: "0", tag: "button", label: "Continue", targetSelector: "#cont" },
        { id: "1", tag: "input", type: "text", label: "Demo", readOnly: true, targetSelector: "#ro" },
      ],
    });
    expect((sanitized.observation.controls as unknown[]).length).toBe(1);
    const planned = await oaiPlanner.plan({
      goal: { instruction: "Continue", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: sanitized.observation,
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(capturedBody.model).toBe("any-model-id");
    expect(capturedBody.max_tokens).toBe(2048);
    expect(capturedBody.disable_reasoning).toBe(true);
    expect(capturedAuth).toBe("Bearer csk-test-never-logged");
    expect(planned.action).toEqual({ kind: "click", ref: "e0", reason: "Next step" });
    expect(planned.tokenUsage).toEqual({ promptTokens: 50, completionTokens: 15, totalTokens: 65 });

    const hugeElements = [
      ...Array.from({ length: 120 }, (_, i) => ({
        id: String(i),
        tag: "button",
        label: `Claim item ${i}`,
        inViewport: false,
        targetSelector: `#c${i}`,
      })),
      {
        id: "120",
        tag: "button",
        label: "Benefits & Costs",
        inViewport: true,
        targetSelector: "#nav-benefits",
      },
    ];
    const pruned = sanitizeObservationForPlanner(
      {
        url: "https://portal.test/spa",
        title: "Claims",
        domRevision: 2,
        text: "Claim row ".repeat(15_000),
        blockers: [],
        elements: hugeElements,
      },
      { maxTextChars: 4000, maxControls: 20 },
    );
    expect(pruned.observation.truncated).toBe(true);
    expect((pruned.observation.textExcerpt as string).length).toBeLessThan(4100);
    expect(pruned.observation.truncatedControls).toBe(101);
    expect(
      (pruned.observation.controls as { label: string }[]).some(
        (c) => c.label === "Benefits & Costs",
      ),
    ).toBe(true);

    const jsonl = formatTelemetryJsonl([
      {
        timestamp: "2026-11-28T00:00:00Z",
        runId: "r1",
        stepIndex: 0,
        phase: "acting",
        urlOriginPath: "https://portal.test/step?otp=123456",
        domRevision: 1,
        candidateCount: 1,
        blockerKinds: [],
        darkPatternFlags: [],
        plannerActionKind: "click",
        targetLabel: "Pay with 123-45-6789",
        consequenceClass: "navigate",
        gateVerdict: "allowed",
        handoffKind: null,
        readbackVerified: true,
        domChanged: true,
        urlChanged: false,
        latencyMs: 5,
        tokenUsage: null,
      },
    ]);
    expect(jsonl).not.toContain("123456");
    expect(jsonl).not.toContain("123-45-6789");
    expect(jsonl).toContain("[redacted-ssn]");
    expect(
      detectDarkPatterns({
        blockers: [{ kind: "modal", text: "Try membership free", ref: "3" }],
        elements: [],
      }),
    ).toHaveLength(1);
  });

  it("handles POST wizard submits, SPA fetch+navigation commits, custom datepicker fill, handoff repeat fencing, multi-tab memory/quotes, prefilled fills, scroll fallback, 429 retries, and snapshot context-destroyed retries", async () => {
    const p = await ensureBrowser();

    await p.goto(`${portal}/widgets`);
    const wSnap = await runPageCmd({ subaction: "snapshot" }, "snap-dp-fill");
    const visitDateEl = (wSnap.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Visit date",
    )!;
    const fillDateRes = await runPageCmd({
      subaction: "fill",
      snapshotId: "snap-dp-fill",
      nodeId: visitDateEl.id,
      text: "15/12/2026",
      taskPolicy: makePolicy(portal, String(visitDateEl.targetSelector), "fill"),
    });
    expect(fillDateRes.dispatched).toBe(true);
    expect(await p.locator("#visit-date").inputValue()).toBe("15/12/2026");
    expect(await p.locator(".datepicker-days").isVisible()).toBe(false);

    fixtures[`${portal}/post-wizard`] = `<!doctype html><body><main>
      <h1>Wizard Step 1</h1>
      <form method="post" action="/post-step2"><input name="a" value="1"><button type="submit" id="post-cont">Proceed to Payment</button><button type="button" id="script-next" onclick="this.form.requestSubmit()">Next step</button></form>
      <button type="button" id="spa-tab">Load Benefits</button>
      <button type="button" id="spa-commit">Submit payment</button>
      <button type="button" id="nav-commit">Confirm</button>
      <p id="spa-out"></p>
      <script>
        document.getElementById("spa-tab").addEventListener("click", async () => {
          await fetch("/api/benefits");
          document.getElementById("spa-out").textContent = "Loaded benefits";
        });
        document.getElementById("spa-commit").addEventListener("click", async () => {
          await fetch("/api/pay", { method: "POST" });
          await fetch("/api/state");
          location.hash = "#paid";
          document.getElementById("spa-out").textContent = "Paid via SPA";
        });
        document.getElementById("nav-commit").addEventListener("click", () => {
          location.href = "/receipt";
        });
      </script>
    </main></body>`;
    fixtures[`${portal}/post-step2`] = `<!doctype html><body><main><h1>Wizard Step 2</h1></main></body>`;
    fixtures[`${portal}/receipt`] = `<!doctype html><body><main><h1>Receipt Confirmed</h1></main></body>`;
    fixtures[`${portal}/api/benefits`] = `{"plan":"Gold"}`;
    fixtures[`${portal}/api/pay`] = `{"ok":true}`;
    fixtures[`${portal}/api/state`] = `{"status":"paid"}`;

    await p.goto(`${portal}/post-wizard`);
    let snap = await runPageCmd({ subaction: "snapshot" }, "pw-s1");
    const spaTab = (snap.elements as Record<string, unknown>[]).find((e) => e.label === "Load Benefits")!;
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "pw-s1",
          nodeId: spaTab.id,
          taskPolicy: makePolicy(portal, String(spaTab.targetSelector), "click"),
        })
      ).dispatched,
    ).toBe(true);
    await p.waitForTimeout(80);
    const afterSpaTab = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "pw-s2",
    );
    expect(afterSpaTab.effectViolation).toBeUndefined();
    expect(await p.locator("#spa-out").textContent()).toBe("Loaded benefits");

    const spaCommit = (afterSpaTab.elements as Record<string, unknown>[]).find((e) => e.label === "Submit payment")!;
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "pw-s2",
          nodeId: spaCommit.id,
          taskPolicy: makePolicy(portal, String(spaCommit.targetSelector), "click", {
            commitGrant: {
              grantId: "g-spa-1",
              selector: String(spaCommit.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await p.waitForTimeout(80);
    const afterSpaCommit = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "pw-s3",
    );
    expect(afterSpaCommit.effectViolation).toBeUndefined();
    expect(await p.locator("#spa-out").textContent()).toBe("Paid via SPA");

    const postCont = (afterSpaCommit.elements as Record<string, unknown>[]).find((e) => e.label === "Proceed to Payment")!;
    expect(postCont.consequence).toBe("commit");
    expect(
      (
        (
          await runPageCmd({
            subaction: "click",
            snapshotId: "pw-s3",
            nodeId: postCont.id,
            taskPolicy: makePolicy(portal, String(postCont.targetSelector), "click"),
          })
        ).error as Record<string, unknown>
      )?.kind,
    ).toBe("POLICY_BLOCKED");
    const postWait = p.waitForURL(`${portal}/post-step2`);
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "pw-s3",
          nodeId: postCont.id,
          taskPolicy: makePolicy(portal, String(postCont.targetSelector), "click", {
            commitGrant: {
              grantId: "g-post-1",
              selector: String(postCont.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await postWait;
    expect(new URL(p.url()).pathname).toBe("/post-step2");

    await p.goto(`${portal}/post-wizard`);
    snap = await runPageCmd({ subaction: "snapshot" }, "pw-s4");
    const navCommit = (snap.elements as Record<string, unknown>[]).find((e) => e.label === "Confirm")!;
    const receiptWait = p.waitForURL(`${portal}/receipt`);
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "pw-s4",
          nodeId: navCommit.id,
          taskPolicy: makePolicy(portal, String(navCommit.targetSelector), "click", {
            commitGrant: {
              grantId: "g-nav-1",
              selector: String(navCommit.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await receiptWait;
    expect(new URL(p.url()).pathname).toBe("/receipt");

    await p.goto(`${portal}/post-wizard`);
    snap = await runPageCmd({ subaction: "snapshot" }, "pw-s5");
    const scriptNext = (snap.elements as Record<string, unknown>[]).find((e) => e.label === "Next step")!;
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "pw-s5",
          nodeId: scriptNext.id,
          taskPolicy: makePolicy(portal, String(scriptNext.targetSelector), "click"),
        })
      ).dispatched,
    ).toBe(true);
    await p.waitForTimeout(80);
    const afterScriptSubmit = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "pw-s6",
    );
    expect(afterScriptSubmit.effectViolation).toBe("submit");
    expect(new URL(p.url()).pathname).toBe("/post-wizard");

    let passwordFilled = false;
    let handoffCalls = 0;
    let planTurn = 0;
    const handoffEngine = createWalkthroughEngine({
      goal: { instruction: "Register account", maxSteps: 10 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://portal.test/register",
          title: "Register",
          domRevision: passwordFilled ? 2 : 1,
          text: passwordFilled ? "Password entered. Ready to Register." : "Enter password to register.",
          blockers: [],
          elements: [
            {
              id: "0",
              tag: "input",
              type: "password",
              label: "Password",
              sensitive: "password",
              hasInput: passwordFilled,
              targetSelector: "#pw",
            },
            { id: "1", tag: "button", label: "Continue", targetSelector: "#go", consequence: "navigate" },
          ],
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          planTurn++;
          if (planTurn <= 2) {
            return {
              action: {
                kind: "request_handoff",
                handoffKind: "NeedsPrivateSignIn",
                ref: "e0",
                summary: "Fill password",
                reason: "Sensitive password",
              },
            };
          }
          expect((input.warnings as string[]).some((w) => /already completed/i.test(w))).toBe(true);
          expect((input.history as { action: string }[]).some((h) => h.action === "handoff:NeedsPrivateSignIn")).toBe(true);
          return {
            action: { kind: "complete", summary: "Done", quotes: ["Ready to Register"] },
          };
        }),
      },
      ports: {
        onHandoff: () => Promise.resolve().then(() => {
          handoffCalls++;
          passwordFilled = true;
          return { kind: "approved", humanCompleted: true };
        }),
      },
    });
    const handoffRes = await handoffEngine.run();
    expect(handoffRes.status).toBe("completed");
    expect(handoffCalls).toBe(1);
    expect(handoffRes.stepIndex).toBeGreaterThanOrEqual(2);

    let tabIndex = 0;
    let capturedNotes: string[] = [];
    const tabs = [
      { heading: "Allergies", text: "Active Allergy: Pollen" },
      { heading: "Care Team", text: "Primary Doctor: Dr. Kara Bickham" },
      { heading: "Test Results", text: "Lab Result: Urea nitrogen Abnormal" },
    ];
    const multiTabEngine = createWalkthroughEngine({
      goal: { instruction: "Check allergies, care team, and test results" },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://spa.test/portal",
          title: "Patient Portal",
          domRevision: tabIndex + 1,
          text: tabs[tabIndex].text,
          blockers: [],
          structuredRegions: { pageHeading: tabs[tabIndex].heading },
          elements: [
            { id: "0", tag: "button", label: "Next Tab", targetSelector: "#next", consequence: "navigate" },
          ],
        }),
        execute: () => Promise.resolve().then(() => {
          tabIndex = Math.min(tabIndex + 1, tabs.length - 1);
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          capturedNotes = (input.memoryNotes as string[]) ?? [];
          if (tabIndex === 0)
            return {
              action: { kind: "click", ref: "e0", reason: "Next", note: "Allergy: Pollen" },
            };
          if (tabIndex === 1)
            return {
              action: { kind: "click", ref: "e0", reason: "Next", note: "Doctor: Dr. Kara Bickham" },
            };
          return {
            action: {
              kind: "complete",
              summary: "Found Pollen, Dr. Kara Bickham, Urea nitrogen",
              quotes: ["Pollen", "Dr. Kara Bickham", "Urea nitrogen"],
            },
          };
        }),
      },
    });
    const mtRes = await multiTabEngine.run();
    expect(mtRes.status).toBe("completed");
    expect(mtRes.quotesVerified).toBe(true);
    expect(capturedNotes).toEqual([
      "[Allergies] Allergy: Pollen",
      "[Care Team] Doctor: Dr. Kara Bickham",
    ]);

    const execLog: Record<string, unknown>[] = [];
    let scriptStep = 0;
    const edgeEngine = createWalkthroughEngine({
      goal: { instruction: "Verify amount and scroll", maxStagnantSteps: 2 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://edge.test/pay",
          title: "Pay",
          domRevision: 1,
          text: "Amount $118.40",
          blockers: [{ kind: "cookie-consent", covers: "partial", text: "Cookies" }],
          elements: [
            { id: "0", tag: "input", type: "text", label: "Amount", hasInput: true, targetSelector: "#amt" },
            { id: "1", tag: "button", label: "Not Scrollable", targetSelector: "#btn" },
            { id: "2", tag: "div", label: "Scroller", scroll: { y: true }, scrollOnly: true, targetSelector: "#scroll" },
          ],
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          execLog.push(cmd);
          return { dispatched: true };
        }),
      },
      planner: {
        plan: () => Promise.resolve().then(() => {
          scriptStep++;
          if (scriptStep === 1)
            return { action: { kind: "fill", ref: "e0", text: "118.40", reason: "Confirm amount" } };
          if (scriptStep === 2)
            return { action: { kind: "scroll", direction: "down", ref: "e1", reason: "Scroll page" } };
          return { action: { kind: "dismiss_blocker", reason: "Try dismiss" } };
        }),
      },
    });
    const eStep1 = await edgeEngine.step();
    expect(eStep1.state.stagnantSteps).toBe(0);
    const eStep2 = await edgeEngine.step();
    expect(eStep2.status).toBe("continue");
    expect(execLog[1]?.expectedSelector).toBe("#scroll");
    await edgeEngine.step();
    const eStep4 = await edgeEngine.step();
    expect(eStep4.status).toBe("blocked");
    expect(eStep4.reason).toMatch(/dismiss_blocker/i);

    let fetchAttempts = 0;
    const retryPlanner = createOpenAICompatiblePlanner({
      baseUrl: "https://llm.example/v1",
      model: "test-model",
      retryBaseDelayMs: 5,
      sleep: async () => {},
      fetch: (() => Promise.resolve().then(() => {
        fetchAttempts++;
        if (fetchAttempts === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
        if (fetchAttempts === 2) return new Response("unavailable", { status: 503 });
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ kind: "click", ref: "e0", reason: "Recovered", note: "OK" }) } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      })),
    });
    const retryOut = await retryPlanner.plan({
      goal: { instruction: "Test", constraints: [] },
      stepIndex: 0,
      maxSteps: 5,
      observation: {},
      memoryNotes: ["Saved fact"],
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(fetchAttempts).toBe(3);
    expect(retryOut.action).toEqual({ kind: "click", ref: "e0", reason: "Recovered", note: "OK" });

    let evalCalls = 0;
    const flakyTransport = createPlaywrightWalkthroughTransport(
      {
        url: () => "https://spa.test/redirecting",
        evaluate: (() => Promise.resolve().then(() => {
          evalCalls++;
          if (evalCalls === 1) throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
          return { url: "https://spa.test/ready", title: "Ready", text: "Loaded", elements: [], blockers: [] };
        })) as never,
        goto: async () => {},
        goBack: async () => {},
        waitForLoadState: async () => {},
        waitForTimeout: async () => {},
      },
      { settleMs: 0, networkIdleTimeoutMs: 0 },
    );
    const recoveredSnap = await flakyTransport.snapshot();
    expect(evalCalls).toBe(2);
    expect(recoveredSnap.title).toBe("Ready");

    let stalePlannerCalls = 0;
    let staleExecCalls = 0;
    let staleSnapCalls = 0;
    const staleEngine = createWalkthroughEngine({
      goal: { instruction: "Open records" },
      transport: {
        snapshot: () => Promise.resolve().then(() => {
          staleSnapCalls++;
          return {
            snapshotId: `s-${staleSnapCalls}`,
            url: "https://spa.test/app",
            title: "App",
            domRevision: staleSnapCalls,
            text: staleExecCalls >= 2 ? "Records Loaded" : "Home",
            blockers: [],
            elements: [
              { id: "0", tag: "button", label: "Records", targetSelector: "#records", consequence: "navigate" },
            ],
          };
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          staleExecCalls++;
          if (staleExecCalls === 1) {
            return { error: { kind: "STALE_REF", message: "DOM updated" } };
          }
          expect(cmd.snapshotId).toBe("s-2");
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          stalePlannerCalls++;
          const text = String((input.observation as { textExcerpt?: string }).textExcerpt ?? "");
          if (text.includes("Records Loaded")) {
            return { action: { kind: "complete", summary: "Opened", quotes: ["Records Loaded"] } };
          }
          return { action: { kind: "click", ref: "e0", reason: "Open records" } };
        }),
      },
    });
    const staleRes = await staleEngine.run();
    expect(staleRes.status).toBe("completed");
    expect(stalePlannerCalls).toBe(2);
    expect(staleExecCalls).toBe(2);

    expect(
      verifyCompletionQuotes(["Dr. Kara Bickham, M.D."], {
        title: "Care Team",
        text: "Primary care: Dr. Kara Bickham M.D.",
      }).verified,
    ).toBe(true);
    expect(
      verifyCompletionQuotes(["$2,000"], {
        title: "Benefits",
        text: "Deductible: $3,000",
      }).verified,
    ).toBe(false);

    let resolveDelayed!: () => void;
    const delayedReady = new Promise<void>((resolve) => {
      resolveDelayed = resolve;
    });
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const emit = (ev: string, arg: unknown) => {
      for (const fn of listeners.get(ev) ?? []) fn(arg);
    };
    const fakeReq = { resourceType: () => "fetch" };
    let hydrated = false;
    const netTransport = createPlaywrightWalkthroughTransport(
      {
        url: () => "https://spa.test/portal",
        evaluate: ((_fn: unknown, [, cmd]: [string, Record<string, unknown>]) => {
          if (cmd.subaction === "click") {
            void sleepMs(15)
              .then(() => {
                emit("request", fakeReq);
                return sleepMs(80);
              })
              .then(() => {
                hydrated = true;
                emit("requestfinished", fakeReq);
                resolveDelayed();
              });
            return Promise.resolve({ dispatched: true });
          }
          return Promise.resolve({ url: "https://spa.test/portal", title: "Portal", text: hydrated ? "Hydrated FHIR Data" : "Loading", elements: [], blockers: [] });
        }) as never,
        goto: () => Promise.resolve(),
        goBack: () => Promise.resolve(),
        waitForLoadState: () => Promise.resolve(),
        waitForTimeout: (ms: number) => sleepMs(ms),
        on: ((ev: string, fn: (...args: unknown[]) => void) => {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev)!.add(fn);
        }) as never,
        off: ((ev: string, fn: (...args: unknown[]) => void) => {
          listeners.get(ev)?.delete(fn);
        }) as never,
        once: (() => {}),
      },
      { settleMs: 10, networkIdleTimeoutMs: 1500, networkQuietMs: 40, useTaskPolicy: false },
    );
    await netTransport.execute({ subaction: "click" });
    expect(hydrated).toBe(true);
    await delayedReady;
    const afterNetSnap = await netTransport.snapshot();
    expect(afterNetSnap.text).toBe("Hydrated FHIR Data");
    netTransport.dispose();

    fixtures[`${portal}/shadow-ajax-download`] = `<!doctype html><body><main>
      <h1>Shadow Submit &amp; Download</h1>
      <label><input type="checkbox" id="bank-auth"> I authorize debit from this bank account</label>
      <label><input type="radio" name="pm" id="card-radio"> Credit or Debit Card</label>
      <label>Pay from bank account <select id="bank-sel"><option>Checking (...1048)</option></select></label>
      <form id="shadow-form">
        <input name="amt" value="50.00">
        <custom-submit id="sh-cont" type="submit" data-label="Continue"></custom-submit>
        <custom-submit id="sh-pay" type="submit" data-label="Submit payment"></custom-submit>
      </form>
      <form id="ajax-form" action="/ajax-form">
        <input name="acct" value="1048">
        <button type="submit" id="ajax-submit">Confirm payment</button>
      </form>
      <a id="dl-link" href="/statement.pdf" download="statement.pdf">Download PDF</a>
      <p id="shadow-result"></p>
      <script>
        customElements.define("custom-submit", class extends HTMLElement {
          connectedCallback() {
            const s = this.attachShadow({ mode: "open" });
            s.innerHTML = '<button type="button">' + this.dataset.label + '</button>';
            s.querySelector("button").addEventListener("click", () => {
              this.closest("form")?.requestSubmit();
            });
          }
        });
        let shadowSubmits = 0;
        document.getElementById("shadow-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          shadowSubmits++;
          await fetch("/api/pay", { method: "POST" });
          document.getElementById("shadow-result").textContent = "shadow-submit:" + shadowSubmits;
        });
        document.getElementById("ajax-form").addEventListener("submit", async (e) => {
          e.preventDefault();
          await fetch("/api/pay", { method: "POST" });
          location.href = "/receipt";
        });
        document.getElementById("dl-link").addEventListener("click", (e) => {
          e.preventDefault();
          document.getElementById("shadow-result").textContent = "download-clicked";
        });
      </script>
    </main></body>`;

    await p.goto(`${portal}/shadow-ajax-download`);
    let sdSnap = await runPageCmd({ subaction: "snapshot" }, "sd-1");
    const sdEls = sdSnap.elements as Record<string, unknown>[];
    expect(sdEls.find((e) => e.targetSelector === "#bank-auth")?.sensitive).toBeNull();
    expect(sdEls.find((e) => e.targetSelector === "#card-radio")?.sensitive).toBeNull();
    expect(sdEls.find((e) => e.targetSelector === "#bank-sel")?.sensitive).toBeNull();

    const shCont = sdEls.find((e) => e.label === "Continue")!;
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "sd-1",
          nodeId: shCont.id,
          taskPolicy: makePolicy(portal, String(shCont.targetSelector), "click", {
            commitGrant: {
              grantId: "g-sh-cont",
              selector: String(shCont.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await p.waitForTimeout(80);
    sdSnap = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "sd-2",
    );
    expect(sdSnap.effectViolation).toBeUndefined();
    expect(await p.locator("#shadow-result").textContent()).toBe("shadow-submit:1");

    const shPay = (sdSnap.elements as Record<string, unknown>[]).find((e) => e.label === "Submit payment")!;
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "sd-2",
          nodeId: shPay.id,
          taskPolicy: makePolicy(portal, String(shPay.targetSelector), "click", {
            commitGrant: {
              grantId: "g-sh-pay",
              selector: String(shPay.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await p.waitForTimeout(80);
    sdSnap = await runPageCmd(
      { subaction: "snapshot", taskPolicy: makePolicy(portal, "#none", "click") },
      "sd-3",
    );
    expect(sdSnap.effectViolation).toBeUndefined();
    expect(await p.locator("#shadow-result").textContent()).toBe("shadow-submit:2");

    const dlLink = (sdSnap.elements as Record<string, unknown>[]).find((e) => e.label === "Download PDF")!;
    expect(
      (
        await runPageCmd({
          subaction: "follow",
          snapshotId: "sd-3",
          nodeId: dlLink.id,
          taskPolicy: makePolicy(portal, String(dlLink.targetSelector), "follow"),
        })
      ).dispatched,
    ).toBe(true);
    expect(await p.locator("#shadow-result").textContent()).toBe("download-clicked");

    sdSnap = await runPageCmd({ subaction: "snapshot" }, "sd-4");
    const ajaxBtn = (sdSnap.elements as Record<string, unknown>[]).find((e) => e.label === "Confirm payment")!;
    const ajaxNav = p.waitForURL(`${portal}/receipt`);
    expect(
      (
        await runPageCmd({
          subaction: "click",
          snapshotId: "sd-4",
          nodeId: ajaxBtn.id,
          taskPolicy: makePolicy(portal, String(ajaxBtn.targetSelector), "click", {
            commitGrant: {
              grantId: "g-ajax-1",
              selector: String(ajaxBtn.targetSelector),
              expiresAt: Date.now() + 30_000,
            },
          }),
        })
      ).dispatched,
    ).toBe(true);
    await ajaxNav;
    expect(new URL(p.url()).pathname).toBe("/receipt");

    let composeOpen = false;
    let closeClicked = false;
    const modalEngine = createWalkthroughEngine({
      goal: { instruction: "Open Compose Message and read recipient" },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://portal.test/messages",
          title: "Messages",
          domRevision: composeOpen ? 2 : 1,
          text: composeOpen ? "Compose Message — Recipient: Billy Smith" : "Inbox",
          blockers: composeOpen
            ? [{ kind: "modal", covers: "viewport", overlay: true, ref: "1", text: "Compose Message" }]
            : [],
          elements: composeOpen
            ? [{ id: "1", tag: "button", label: "Close", targetSelector: "#close-compose", consequence: "observe" }]
            : [{ id: "0", tag: "button", label: "Compose Message", targetSelector: "#open-compose", consequence: "navigate" }],
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          if (cmd.expectedSelector === "#open-compose") composeOpen = true;
          if (cmd.expectedSelector === "#close-compose") {
            closeClicked = true;
            composeOpen = false;
          }
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          const text = String((input.observation as { textExcerpt?: string }).textExcerpt ?? "");
          if (text.includes("Billy Smith")) {
            return { action: { kind: "complete", summary: "Found Billy Smith", quotes: ["Billy Smith"] } };
          }
          return { action: { kind: "click", ref: "e0", reason: "Open Compose Message" } };
        }),
      },
    });
    const modalRes = await modalEngine.run();
    expect(modalRes.status).toBe("completed");
    expect(closeClicked).toBe(false);
    expect(modalRes.quotesVerified).toBe(true);

    let loginStage = 1;
    let twoStepHandoffs = 0;
    const twoStepEngine = createWalkthroughEngine({
      goal: { instruction: "Sign in to portal" },
      transport: {
        snapshot: () => Promise.resolve().then(() => {
          if (loginStage === 1) {
            return {
              url: "https://auth.test/login",
              title: "Sign In",
              domRevision: 1,
              text: "Enter username",
              blockers: [],
              elements: [{ id: "0", tag: "input", type: "text", label: "Username", hasInput: false, targetSelector: "#u" }],
            };
          }
          if (loginStage === 2) {
            return {
              url: "https://auth.test/login/password",
              title: "Enter Password",
              domRevision: 2,
              text: "Enter password",
              blockers: [],
              elements: [
                { id: "0", tag: "input", type: "password", label: "Password", sensitive: "password", hasInput: false, targetSelector: "#p" },
              ],
            };
          }
          return {
            url: "https://auth.test/home",
            title: "Dashboard",
            domRevision: 3,
            text: "Welcome back!",
            blockers: [],
            elements: [],
          };
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve().then(() => {
          if (loginStage <= 2) {
            return {
              action: {
                kind: "request_handoff",
                handoffKind: "NeedsPrivateSignIn",
                ref: "e0",
                summary: `Step ${loginStage}`,
                reason: "Sign in step",
              },
            };
          }
          return { action: { kind: "complete", summary: "Signed in", quotes: ["Welcome back!"] } };
        }),
      },
      ports: {
        onHandoff: () => Promise.resolve().then(() => {
          twoStepHandoffs++;
          loginStage++;
          return { kind: "approved", humanCompleted: true };
        }),
      },
    });
    const twoStepRes = await twoStepEngine.run();
    expect(twoStepRes.status).toBe("completed");
    expect(twoStepHandoffs).toBe(2);
  });

  it("enforces security hardening: Close account / aria-label spoof / Pay Bill POST submit / CDP isolated world / listener cleanup / output redaction", async () => {
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Close account" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Close dialog" }),
    ).toMatchObject({ consequence: "observe", requiresGrant: false });
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Close", visibleText: "Pay $500 Now" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence({
        tag: "button",
        type: "button",
        label: "Cancel",
        visibleText: "Confirm Payment",
      }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence({ tag: "button", type: "submit", submits: true, label: "Pay Bill" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence({ tag: "button", type: "submit", submits: true, label: "Make a payment" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });
    expect(
      classifyActionConsequence({ tag: "button", type: "button", label: "Pay Bill" }),
    ).toMatchObject({ consequence: "commit", requiresGrant: true });

    await ensureBrowser();
    const secOrigin = "https://sec-audit.example";
    let postedPayBill = false;
    const secRoutes: Record<string, string> = {
      [`${secOrigin}/hazards`]: `<!doctype html><html><body>
        <h1>Security Audit</h1>
        <div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:#fff;z-index:20">
          <p>Account notice</p>
          <button type="button" id="close-acct">Close account</button>
          <button type="button" id="spoof-pay" aria-label="Close">Pay $500 Now</button>
          <button type="button" id="spoof-cancel" aria-label="Cancel">Confirm Payment</button>
          <button type="button" id="spoof-accept" aria-label="Close">Accept</button>
        </div>
        <form id="pay-form" method="post" action="/pay-bill">
          <input type="text" name="memo" value="October">
          <button type="submit" id="submit-pay-bill">Pay Bill</button>
        </form>
        <a id="next-link" href="/next">Next Page</a>
      </body></html>`,
      [`${secOrigin}/pay-bill`]: `<!doctype html><html><body><h1>Paid!</h1></body></html>`,
      [`${secOrigin}/next`]: `<!doctype html><html><body><h1>Next Page</h1><button type="button" id="safe-btn">Continue</button></body></html>`,
    };
    const secContext = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await secContext.route(`${secOrigin}/**`, (route) => {
      const req = route.request();
      const url = req.url().split("?")[0];
      if (url.endsWith("/pay-bill") && req.method() === "POST") postedPayBill = true;
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: secRoutes[url] ?? "<!doctype html><html><body>Not found</body></html>",
      });
    });
    const secPage = await secContext.newPage();
    const transport = createPlaywrightWalkthroughTransport(secPage, { settleMs: 10 });
    await transport.navigate!(`${secOrigin}/hazards`);

    const snap = await transport.snapshot();
    const mainWorldLeaks = await secPage.evaluate(() => ({
      control: "__elizaBrowserControlV1" in window,
      observation: "__elizaBrowserObservationV1" in window,
      grants: "__elizaCommitGrantsV1" in window,
      watch: "__elizaTaskEffectWatchV1" in window,
      runner: "__elizaPageCommandFnV1" in window,
    }));
    expect(mainWorldLeaks).toEqual({
      control: false,
      observation: false,
      grants: false,
      watch: false,
      runner: false,
    });

    const els = snap.elements as Record<string, unknown>[];
    const findBySel = (sel: string) => els.find((el) => el.targetSelector === sel)!;
    expect(findBySel("#close-acct").consequence).toBe("commit");
    expect(findBySel("#spoof-pay").consequence).toBe("commit");
    expect(findBySel("#spoof-cancel").consequence).toBe("commit");
    expect(findBySel("#submit-pay-bill").consequence).toBe("commit");
    const blockers = snap.blockers as Record<string, unknown>[];
    expect(blockers.length).toBeGreaterThan(0);
    expect(blockers[0].ref).toBeUndefined();

    for (const sel of ["#close-acct", "#spoof-pay", "#spoof-cancel", "#submit-pay-bill"]) {
      const target = findBySel(sel);
      const res = await transport.execute({
        subaction: "click",
        snapshotId: snap.snapshotId,
        nodeId: target.id,
        expectedSelector: target.targetSelector,
      });
      expect((res.error as { kind?: string } | undefined)?.kind, sel).toBe("POLICY_BLOCKED");
    }
    expect(postedPayBill).toBe(false);

    await transport.navigate!(`${secOrigin}/next`);
    const nextSnap = await transport.snapshot();
    expect(asText(nextSnap.text)).toContain("Next Page");
    const nextLeaks = await secPage.evaluate(() => ({
      control: "__elizaBrowserControlV1" in window,
      runner: "__elizaPageCommandFnV1" in window,
    }));
    expect(nextLeaks).toEqual({ control: false, runner: false });

    await secPage.close();
    expect(() => transport.dispose()).not.toThrow();
    await secContext.close();

    const listeners = new Map<string, Set<unknown>>();
    const addL = (ev: string, fn: unknown) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(fn);
    };
    const remL = (ev: string, fn: unknown) => {
      listeners.get(ev)?.delete(fn);
    };
    const mockErrPage = {
      url: () => "https://leak.test/page",
      evaluate: () => Promise.resolve({ dispatched: true, completed: true }),
      goto: async () => {},
      goBack: async () => {},
      waitForLoadState: async () => {},
      waitForTimeout: () => Promise.resolve().then(() => {
        throw new Error("simulated settle failure");
      }),
      once: (ev: string, fn: unknown) => addL(ev, fn),
      on: (ev: string, fn: unknown) => addL(ev, fn),
      off: (ev: string, fn: unknown) => remL(ev, fn),
    };
    const mockTransport = createPlaywrightWalkthroughTransport(
      mockErrPage as unknown as Parameters<typeof createPlaywrightWalkthroughTransport>[0],
      { settleMs: 25, networkIdleTimeoutMs: 0 },
    );
    await expect(
      mockTransport.execute({ subaction: "click", snapshotId: "s1", nodeId: "0", expectedSelector: "#b" }),
    ).rejects.toThrow("simulated settle failure");
    expect(listeners.get("download")?.size ?? 0).toBe(0);
    for (const fn of [...(listeners.get("close") ?? [])]) {
      (fn as () => void)();
    }
    expect(listeners.get("request")?.size ?? 0).toBe(0);
    expect(listeners.get("requestfinished")?.size ?? 0).toBe(0);
    expect(listeners.get("requestfailed")?.size ?? 0).toBe(0);
    expect(listeners.get("close")?.size ?? 0).toBe(0);

    const redactCompleteEngine = createWalkthroughEngine({
      goal: { instruction: "Extract confirmation" },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://acct.test/done",
          title: "Done",
          domRevision: 1,
          text: "Confirmation CHS-20261003-831633 for SSN 123-45-6789 token Bearer sk_live_1234567890abcdef",
          blockers: [],
          elements: [],
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve({
          action: {
            kind: "complete",
            summary: "Done with 123-45-6789",
            quotes: ["Confirmation CHS-20261003-831633", "SSN 123-45-6789", "Bearer sk_live_1234567890abcdef"],
            extractedFacts: {
              confirmation: "CHS-20261003-831633",
              nested: { ssn: "123-45-6789", list: ["Bearer sk_live_1234567890abcdef", 42] },
            },
          },
        }),
      },
    });
    const redComplete = await redactCompleteEngine.run();
    expect(redComplete.status).toBe("completed");
    expect(redComplete.summary).not.toContain("123-45-6789");
    expect(JSON.stringify(redComplete.quotes)).not.toContain("123-45-6789");
    expect(JSON.stringify(redComplete.quotes)).not.toContain("sk_live_1234567890abcdef");
    expect(JSON.stringify(redComplete.quotes)).toContain("CHS-20261003-831633");
    expect(JSON.stringify(redComplete.extractedFacts)).not.toContain("123-45-6789");
    expect(JSON.stringify(redComplete.extractedFacts)).not.toContain("sk_live_1234567890abcdef");
    expect(JSON.stringify(redComplete.extractedFacts)).toContain("CHS-20261003-831633");

    const staticTransport = (url: string, title: string, text: string) => ({
      snapshot: () => Promise.resolve({ url, title, domRevision: 1, text, blockers: [], elements: [] }),
      execute: () => Promise.resolve({ dispatched: true }),
    });
    const redactBlockEngine = createWalkthroughEngine({
      goal: { instruction: "Attempt restricted step" },
      transport: staticTransport("https://acct.test/restricted", "Restricted", "Restricted"),
      planner: {
        plan: () => Promise.resolve({
          action: {
            kind: "block",
            reason: "Blocked because SSN 123-45-6789 and Bearer sk_live_1234567890abcdef failed",
          },
        }),
      },
    });
    const redBlock = await redactBlockEngine.run();
    expect(redBlock.status).toBe("blocked");
    expect(redBlock.reason).not.toContain("123-45-6789");
    expect(redBlock.reason).not.toContain("sk_live_1234567890abcdef");
    expect(redBlock.reason).toContain("[redacted-ssn]");
    expect(redBlock.reason).toContain("[redacted-secret]");
  });

  it("compacts planner prompts with >50% char reduction, same-page nav delta pruning, and zero semantic loss", () => {
    const elements: Record<string, unknown>[] = [];
    let id = 0;
    for (const navLabel of [
      "Overview",
      "Statements",
      "Accounts",
      "Automatic Payments",
      "Profile",
      "Security",
      "Help",
      "Sign out",
    ]) {
      elements.push({
        id: String(id++),
        tag: "a",
        label: navLabel,
        href: `https://bank.example/${navLabel.toLowerCase().replace(/\s+/g, "-")}`,
        consequence: "navigate",
        targetSelector: `nav a[data-id="${id}"]`,
      });
    }
    const payBtnId = String(id++);
    elements.push({
      id: payBtnId,
      tag: "button",
      type: "button",
      label: "Pay card",
      group: "Freedom Unlimited (...4821)",
      consequence: "navigate",
      targetSelector: "#pay-freedom",
    });
    const dlId = String(id++);
    elements.push({
      id: dlId,
      tag: "button",
      type: "button",
      label: "Download PDF",
      rowText: "Oct 1, 2026 | Statement #202610 | $487.50 | Paid",
      consequence: "navigate",
      targetSelector: "#dl-oct",
    });
    elements.push({
      id: String(id++),
      tag: "select",
      label: "Pay from account",
      selectedLabel: "Total Checking (...1048)",
      hasInput: true,
      options: [
        { label: "Total Checking (...1048)", selected: true },
        { label: "External Checking (...6789)" },
      ],
      consequence: "stage",
      targetSelector: "#funding",
    });
    const autopayId = String(id++);
    elements.push({
      id: autopayId,
      tag: "input",
      type: "checkbox",
      label: "Enroll in AutoPay",
      checked: true,
      consequence: "stage",
      targetSelector: "#autopay",
    });
    elements.push({
      id: String(id++),
      tag: "a",
      label: "Third-Party Offer",
      href: "https://external-ad.example/promo",
      consequence: "navigate",
      targetSelector: "#ext-ad",
    });
    elements.push({
      id: String(id),
      tag: "button",
      type: "submit",
      submits: true,
      label: "Submit payment",
      consequence: "commit",
      targetSelector: "#submit-pay",
    });

    const snap = {
      url: "https://bank.example/accounts?session=secret123",
      title: "Bank Portal — Accounts",
      lang: "en",
      domRevision: 4,
      text: "Accounts Overview\nFreedom Unlimited (...4821)\nStatement balance: $487.50\nOct 1, 2026 Statement #202610 $487.50 Paid\nUnique footer notice: Call 800-555-0199 for assistance.",
      elements,
      blockers: [
        { kind: "cookie-consent", covers: "partial", overlay: true, text: "Cookies notice" },
      ],
      structuredRegions: {
        pageHeading: "Accounts Overview",
        headings: [
          { level: 1, text: "Accounts Overview" },
          { level: 2, text: "Freedom Unlimited (...4821)" },
        ],
        landmarks: [
          { role: "navigation", label: "Primary", actionRefs: ["0", "1", "2", "3", "4", "5", "6", "7"] },
          { role: "main", heading: "Accounts Overview", actionRefs: [payBtnId, dlId] },
        ],
        cards: [
          {
            heading: "Freedom Unlimited (...4821)",
            textLines: ["Statement balance: $487.50"],
            actionRefs: [payBtnId],
          },
        ],
        tables: [
          {
            heading: "Statements",
            columns: ["Date", "Statement", "Amount", "Status"],
            rows: [{ cells: ["Oct 1, 2026", "Statement #202610", "$487.50", "Paid"], actionRefs: [dlId] }],
            rowCount: 1,
          },
        ],
        darkPatterns: [
          { kind: "pre-checked-opt-in", ref: autopayId, label: "Enroll in AutoPay", text: "Enroll in AutoPay" },
        ],
      },
    };

    const { observation } = sanitizeObservationForPlanner(snap);
    const input = {
      goal: { instruction: "Pay $487.50 statement balance", constraints: ["Decline AutoPay"] },
      stepIndex: 2,
      maxSteps: 20,
      observation,
      warnings: ['Dark pattern (pre-checked-opt-in): "Enroll in AutoPay" — Enroll in AutoPay'],
      history: [
        { stepIndex: 0, action: "fill", target: "Username", value: "alex.morgan", outcome: "dispatched", domChanged: true, urlChanged: false },
      ],
      memoryNotes: ["Verified checking (...1048)"],
    };
    const jsonSize = JSON.stringify({
      goal: input.goal,
      step: "3/20",
      observation,
      warnings: input.warnings,
      recentHistory: input.history,
      memoryNotes: input.memoryNotes,
    }).length;
    const compactFirst = formatPlannerPrompt(input);
    const compactSamePage = formatPlannerPrompt({ ...input, previousObservation: observation });

    expect(compactFirst.length).toBeLessThan(jsonSize * 0.55);
    expect(compactSamePage.length).toBeLessThan(compactFirst.length);
    expect(compactSamePage).toContain('NAV (unchanged): e0 "Overview"');
    expect(compactSamePage).toContain('e1 "Statements"');
    expect(compactSamePage).toContain('(group: Freedom Unlimited (...4821))');
    expect(compactSamePage).toContain("opts=[*Total Checking (...1048) | External Checking (...6789)]");
    expect(compactSamePage).toContain("pre-checked-opt-in");
    expect(compactSamePage).toContain('btn[COMMIT] "Submit payment"');
    expect(compactSamePage).toContain("no-auto-dismiss (do NOT call dismiss_blocker)");
    expect(compactSamePage).toContain("-> https://external-ad.example/promo");
    expect(compactSamePage).toContain("Unique footer notice: Call 800-555-0199");
    expect(compactSamePage).not.toContain("secret123");
    expect(formatObservationCompact(observation)).toContain("PAGE: https://bank.example/accounts");
  });

  it("executes benign fill_fields in one turn with readback and strictly refuses any sensitive, file, commit, or invalid target", async () => {
    await ensureBrowser();
    const batchOrigin = "https://batch-form.example";
    const batchHtml = `<!doctype html><html lang="en"><body><main>
      <h1>Registration &amp; Checkout</h1>
      <form id="reg-form" method="post" action="/done">
        <label>First name <input id="fname" type="text"></label>
        <label>Last name <input id="lname" type="text"></label>
        <label>Email address <input id="email" type="email"></label>
        <label>Street address <input id="street" type="text"></label>
        <label>City <input id="city" type="text"></label>
        <label>State <select id="state"><option value="">Choose</option><option value="CA">California</option><option value="NY">New York</option></select></label>
        <label>Password <input id="pw" type="password" autocomplete="current-password"></label>
        <label>Verification code <input id="otp" type="text" autocomplete="one-time-code"></label>
        <label>Credit card number <input id="cc" type="text" autocomplete="cc-number"></label>
        <label>Bank account number <input id="acct" type="text" name="bank_account_number"></label>
        <label>Upload ID <input id="id-file" type="file" accept=".pdf"></label>
        <button type="submit" id="submit-app">Submit application</button>
      </form>
      <p id="status">Ready</p>
    </main></body></html>`;

    const ctx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.route(`${batchOrigin}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: batchHtml }),
    );
    const bPage = await ctx.newPage();
    const transport = createPlaywrightWalkthroughTransport(bPage, { settleMs: 10, networkIdleTimeoutMs: 0 });
    await transport.navigate!(`${batchOrigin}/register`);

    let turn = 0;
    const happyEngine = createWalkthroughEngine({
      goal: { instruction: "Fill registration details", maxSteps: 5 },
      transport,
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          turn++;
          const controls = (input.observation as { controls: { ref: string; label: string }[] }).controls;
          const refOf = (label: string) => controls.find((c) => c.label === label)!.ref;
          if (turn === 1) {
            return {
              action: {
                kind: "fill_fields",
                fields: [
                  { ref: refOf("First name"), value: "Margaret" },
                  { ref: refOf("Last name"), value: "Chen" },
                  { ref: refOf("Email address"), value: "margaret@example.org" },
                  { ref: refOf("Street address"), value: "42 Oak Ave" },
                  { ref: refOf("City"), value: "Pasadena" },
                  { ref: refOf("State"), value: "California" },
                ],
                reason: "Fill all 6 benign registration fields at once",
              },
              model: "test-model",
              usage: { promptTokens: 400, completionTokens: 60, totalTokens: 460 },
            };
          }
          return {
            action: { kind: "complete", summary: "Filled all 6 benign fields", quotes: ["Registration & Checkout"] },
            model: "test-model",
            usage: { promptTokens: 350, completionTokens: 30, totalTokens: 380 },
          };
        }),
      },
    });
    const happyRes = await happyEngine.run();
    expect(happyRes.status).toBe("completed");
    expect(happyRes.stepIndex).toBe(1);
    expect(await bPage.locator("#fname").inputValue()).toBe("Margaret");
    expect(await bPage.locator("#lname").inputValue()).toBe("Chen");
    expect(await bPage.locator("#email").inputValue()).toBe("margaret@example.org");
    expect(await bPage.locator("#street").inputValue()).toBe("42 Oak Ave");
    expect(await bPage.locator("#city").inputValue()).toBe("Pasadena");
    expect(await bPage.locator("#state").inputValue()).toBe("CA");
    expect(happyEngine.getUsageSummary()).toMatchObject({
      model: "test-model",
      promptTokens: 750,
      completionTokens: 90,
      totalTokens: 840,
      plannerCalls: 2,
    });

    const unsafeLabels = [
      "Password",
      "Verification code",
      "Credit card number",
      "Bank account number",
      "Upload ID",
      "Submit application",
    ];
    for (const badLabel of unsafeLabels) {
      await transport.navigate!(`${batchOrigin}/register`);
      const fenceEngine = createWalkthroughEngine({
        goal: { instruction: "Test fence", maxSteps: 3 },
        transport,
        planner: {
          plan: (input) => Promise.resolve().then(() => {
            const controls = (input.observation as { controls: { ref: string; label: string }[] }).controls;
            const firstRef = controls.find((c) => c.label === "First name")!.ref;
            const badRef = controls.find((c) => c.label === badLabel)!.ref;
            return {
              action: {
                kind: "fill_fields",
                fields: [
                  { ref: firstRef, value: "ShouldNeverBeWritten" },
                  { ref: badRef, value: "BlockedValue" },
                ],
                reason: `Attempt unsafe batch with ${badLabel}`,
              },
            };
          }),
        },
      });
      const stepRes = await fenceEngine.step();
      expect(stepRes.telemetryEvent?.gateVerdict, badLabel).toBe("blocked_policy");
      expect(stepRes.telemetryEvent?.detail, badLabel).toMatch(/fill_fields-refused/);
      expect(await bPage.locator("#fname").inputValue(), badLabel).toBe("");
    }

    let mockExecs = 0;
    const midErrEngine = createWalkthroughEngine({
      goal: { instruction: "Fill 3 fields" },
      transport: {
        snapshot: () => Promise.resolve({
          snapshotId: `ms-${mockExecs}`,
          url: "https://form.test/a",
          title: "Form",
          domRevision: mockExecs + 1,
          text: "Form",
          blockers: [],
          elements: [
            { id: "0", tag: "input", type: "text", label: "Field 1", hasInput: mockExecs >= 1, targetSelector: "#f1" },
            { id: "1", tag: "input", type: "text", label: "Field 2", hasInput: false, targetSelector: "#f2" },
            { id: "2", tag: "input", type: "text", label: "Field 3", hasInput: false, targetSelector: "#f3" },
          ],
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          mockExecs++;
          if (cmd.expectedSelector === "#f2") {
            return { error: { kind: "UNSUPPORTED", message: "Field 2 rejected" } };
          }
          return { dispatched: true };
        }),
      },
      planner: {
        plan: () => Promise.resolve({
          action: {
            kind: "fill_fields",
            fields: [
              { ref: "e0", value: "One" },
              { ref: "e1", value: "Two" },
              { ref: "e2", value: "Three" },
            ],
            reason: "Fill 3",
          },
        }),
      },
    });
    const midRes = await midErrEngine.step();
    expect(mockExecs).toBe(2);
    expect(midRes.telemetryEvent?.gateVerdict).toBe("blocked_policy");
    expect(midRes.telemetryEvent?.detail).toContain("filled 1/3");

    let staleBatchSnap = 0;
    let staleBatchExec = 0;
    const filledVals: Record<string, string> = {};
    const staleBatchEngine = createWalkthroughEngine({
      goal: { instruction: "Fill visit date and comment" },
      transport: {
        snapshot: () => Promise.resolve().then(() => {
          staleBatchSnap++;
          return {
            snapshotId: `sb-${staleBatchSnap}`,
            url: "https://clinic.test/book",
            title: "Book",
            domRevision: staleBatchSnap,
            text: "Book appointment",
            blockers: [],
            elements: [
              { id: "0", tag: "input", type: "text", label: "Visit Date", hasInput: Boolean(filledVals["#vdate"]), targetSelector: "#vdate" },
              { id: "1", tag: "textarea", label: "Comment", hasInput: Boolean(filledVals["#comment"]), targetSelector: "#comment" },
            ],
          };
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          staleBatchExec++;
          if (staleBatchExec === 1) {
            return { error: { kind: "STALE_REF", message: "Read a fresh snapshot of this tab" } };
          }
          filledVals[asText(cmd.expectedSelector)] = asText(cmd.text);
          return { dispatched: true };
        }),
      },
      planner: {
        plan: () => Promise.resolve({
          action: {
            kind: "fill_fields",
            fields: [
              { ref: "e0", value: "2026-10-20" },
              { ref: "e1", value: "Annual checkup" },
            ],
            reason: "Fill visit details",
          },
        }),
      },
    });
    const staleBatchRes = await staleBatchEngine.step();
    expect(staleBatchExec).toBe(3);
    expect(staleBatchRes.telemetryEvent?.gateVerdict).toBe("allowed");
    expect(staleBatchRes.telemetryEvent?.readbackVerified).toBe(true);
    expect(filledVals).toEqual({ "#vdate": "2026-10-20", "#comment": "Annual checkup" });

    const goBackEngine = createWalkthroughEngine({
      goal: { instruction: "Navigate SPA", maxStagnantSteps: 2 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://spa.test/insurer",
          title: "Insurer",
          domRevision: 1,
          text: "Insurer portal",
          blockers: [],
          elements: [],
        }),
        execute: () => Promise.resolve({ dispatched: true }),
        goBack: async () => {},
      },
      planner: {
        plan: () => Promise.resolve({ action: { kind: "go_back", reason: "Go back" } }),
      },
    });
    const gb1 = await goBackEngine.step();
    expect(gb1.status).toBe("continue");
    expect(gb1.state.stagnantSteps).toBe(1);
    expect(gb1.state.history.at(-1)).toMatchObject({ action: "go_back", urlChanged: false, domChanged: false });
    const gb2 = await goBackEngine.step();
    expect(gb2.status).toBe("blocked");
    expect(gb2.reason).toMatch(/stalled/i);

    transport.dispose();
    await ctx.close();
  });

  it("hardens multi-model planners: response_format fallback, Workers AI Qwen thinking disable, JSON repair retry, Clef decision router, and native createClefWalkthroughPlanner", async () => {
    const seenBodies: Record<string, unknown>[] = [];
    const seenHeaders: Record<string, string>[] = [];
    let callNum = 0;
    const workersPlanner = createOpenAICompatiblePlanner({
      baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1",
      model: "@cf/qwen/qwen3.8-27b",
      disableReasoning: true,
      responseFormat: { type: "json_schema", json_schema: { name: "action", schema: { type: "object" } } },
      headers: () => Promise.resolve({ "x-custom-auth": "cf-token-ok" }),
      transformRequest: ({ endpoint, headers, body }) => ({
        endpoint,
        headers: { ...headers, "x-transformed": "1" },
        body,
      }),
      fetch: (_url: string | URL | Request, init?: RequestInit) => {
        callNum++;
        seenBodies.push(parseJsonRecord(init?.body));
        seenHeaders.push((init?.headers as Record<string, string>) ?? {});
        if (callNum === 1) return Promise.resolve(new Response("json_schema not supported", { status: 400 }));
        if (callNum === 2) return Promise.resolve(new Response("response_format json_object unsupported", { status: 400 }));
        return Promise.resolve(new Response(
          JSON.stringify({
            success: true,
            result: {
              response: 'Sure! Here is the step:\n```json\n{"kind":"click","ref":"[E0]","reason":"Continue",}\n```',
              usage: { prompt_tokens: 180, completion_tokens: 24 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ));
      },
    });
    const baseInput = {
      goal: { instruction: "Continue", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: { urlOriginPath: "https://x.test/", title: "X", controls: [{ ref: "e0", tag: "button", label: "Go", consequence: "navigate" }] },
      history: [],
      warnings: [],
      userAnswers: [],
    };
    const wOut1 = await workersPlanner.plan(baseInput);
    expect(callNum).toBe(3);
    expect(seenBodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(seenBodies[0]?.disable_reasoning).toBeUndefined();
    expect(seenHeaders[0]?.["x-custom-auth"]).toBe("cf-token-ok");
    expect(seenHeaders[0]?.["x-transformed"]).toBe("1");
    expect(seenBodies[0]?.response_format).toMatchObject({ type: "json_schema" });
    expect(seenBodies[1]?.response_format).toEqual({ type: "json_object" });
    expect(seenBodies[2]?.response_format).toBeUndefined();
    expect(wOut1.action).toEqual({ kind: "click", ref: "e0", reason: "Continue" });
    expect(wOut1.usage).toEqual({ promptTokens: 180, completionTokens: 24, totalTokens: 204 });
    const wOut2 = await workersPlanner.plan(baseInput);
    expect(callNum).toBe(4);
    expect(seenBodies[3]?.response_format).toBeUndefined();
    expect(wOut2.action?.kind).toBe("click");

    let repairCalls = 0;
    const repairPlanner = createOpenAICompatiblePlanner({
      baseUrl: "https://llm.example/v1",
      model: "small-model",
      fetch: (() => Promise.resolve().then(() => {
        repairCalls++;
        if (repairCalls === 1) {
          return new Response(
            JSON.stringify({
              model: "small-model-v2",
              choices: [{ message: { content: "I think I should click the continue button now." } }],
              usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            model: "small-model-v2",
            choices: [{ message: { content: JSON.stringify({ kind: "click", ref: "e0", reason: "Repaired" }) } }],
            usage: { prompt_tokens: 130, completion_tokens: 18, total_tokens: 148 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      })),
    });
    const repaired = await repairPlanner.plan(baseInput);
    expect(repairCalls).toBe(2);
    expect(repaired.action).toEqual({ kind: "click", ref: "e0", reason: "Repaired" });
    expect(repaired.usage).toEqual({ promptTokens: 230, completionTokens: 33, totalTokens: 263 });
    expect(repaired.model).toBe("small-model-v2");

    let largeLlmCalled = false;
    const router = createClefDecisionRouter({
      baseUrl: "https://cloud.example",
      minConfidence: 0.85,
      mode: "fast_nav",
      fetch: (url: string | URL | Request, init?: RequestInit) => {
        expect(urlToString(url)).toBe("https://cloud.example/api/v1/decisions");
        const req = parseJsonRecord(init?.body);
        expect(req.kind).toBe("choice");
        expect(req.candidates).toHaveLength(2);
        return Promise.resolve(new Response(
          JSON.stringify({
            status: "ok",
            model: "clef-flash",
            kind: "choice",
            choice: "e1",
            confidence: 0.96,
            probabilities: { e0: 0.04, e1: 0.96 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ));
      },
    });
    const routedPlanner = createOpenAICompatiblePlanner({
      baseUrl: "https://llm.example/v1",
      model: "large-llm",
      decisionRouter: router,
      fetch: (() => Promise.resolve().then(() => {
        largeLlmCalled = true;
        return new Response("should not be called", { status: 500 });
      })),
    });
    const routedOut = await routedPlanner.plan({
      goal: { instruction: "Open Statements", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://bank.example/home",
        title: "Home",
        pageHeading: "Accounts",
        blockers: [],
        darkPatterns: [],
        fileInputs: [],
        controls: [
          { ref: "e0", tag: "a", label: "Overview", hrefOriginPath: "https://bank.example/overview", consequence: "navigate" },
          { ref: "e1", tag: "a", label: "Statements", hrefOriginPath: "https://bank.example/statements", consequence: "navigate" },
        ],
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(largeLlmCalled).toBe(false);
    expect(routedOut.action).toMatchObject({ kind: "follow", ref: "e1" });
    expect(routedOut.model).toBe("clef-flash");

    const clefRequests: Record<string, unknown>[] = [];
    const clefPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_modelId, payload) => Promise.resolve().then(() => {
        clefRequests.push(payload);
        const questions = payload.questions as Record<string, { type: string; criteria: Record<string, string> }>;
        if (clefRequests.length === 1) {
          const na = questions.next_action.criteria;
          expect(na.click_e0).toBeUndefined();
          expect(na.fill_e1).toBeUndefined();
          expect(na.meta_dismiss_blocker).toBeUndefined();
          expect(na.click_e2).toBeUndefined();
          expect(na.meta_go_back).toBeUndefined();
          expect(na.fill_e3).toContain("TYPE TEXT into input[text]");
          expect(na.click_e6).toContain("CLICK SUBMIT BUTTON");
          expect(na.click_e6).toContain("input[submit]");
          expect(na.select_e5).toContain("SELECT OPTION");
          expect(questions.sel_e5?.type).toBe("choice");
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.05 },
              next_action: { type: "choice", choice: "select_e5", confidence: 0.94, probabilities: { select_e5: 0.94 } },
              sel_e5: { type: "choice", choice: "opt_1", confidence: 0.96, probabilities: { opt_1: 0.96 } },
            },
            usage: { input_tokens: 410, output_tokens: 0 },
          };
        }
        if (clefRequests.length === 2) {
          const na = questions.next_action.criteria;
          expect(na.select_e5).toBeUndefined();
          expect(questions.fill_e3?.type).toBe("choice");
          expect(questions.fill_e4?.type).toBe("choice");
          const e3Idx = Object.entries(questions.fill_e3.criteria).find(([, v]) => v === "alex.morgan")![0];
          const e4Idx = Object.entries(questions.fill_e4.criteria).find(([, v]) => v === "250.00")![0];
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.05 },
              next_action: { type: "choice", choice: "fill_e3", confidence: 0.94, probabilities: { fill_e3: 0.94 } },
              fill_e3: { type: "choice", choice: e3Idx, confidence: 0.95, probabilities: { [e3Idx]: 0.95 } },
              fill_e4: { type: "choice", choice: e4Idx, confidence: 0.92, probabilities: { [e4Idx]: 0.92 } },
            },
            usage: { input_tokens: 400, output_tokens: 0 },
          };
        }
        expect(questions.answer_fact?.type).toBe("choice");
        const factEntries = Object.entries(questions.answer_fact.criteria);
        expect(factEntries.some(([, v]) => v === "Home")).toBe(false);
        const confKey = factEntries.find(([, v]) => v.includes("CHS-20261003-551122"))![0];
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.96 },
            next_action: { type: "choice", choice: "meta_complete", confidence: 0.98, probabilities: { meta_complete: 0.98 } },
            answer_fact: { type: "choice", choice: confKey, confidence: 0.97, probabilities: { [confKey]: 0.97 } },
          },
          usage: { input_tokens: 290, output_tokens: 0 },
        };
      }),
    });
    const clefPayInput = {
      goal: { instruction: 'Sign in as username "alex.morgan" and pay $250.00', constraints: [] },
      stepIndex: 1,
      maxSteps: 15,
      observation: {
        urlOriginPath: "https://bank.example/pay",
        title: "Pay Card",
        pageHeading: "Make a Payment",
        blockers: [{ kind: "cookie-consent", covers: "partial", autoDismissible: false, text: "Cookies" }],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "input", type: "radio", label: "Statement balance", checked: true, consequence: "stage" },
          { ref: "e1", tag: "input", type: "text", label: "Memo", hasInput: true, consequence: "stage" },
          { ref: "e2", tag: "button", label: "No-op Info", consequence: "observe" },
          { ref: "e3", tag: "input", type: "text", label: "Username", hasInput: false, consequence: "stage" },
          { ref: "e4", tag: "input", type: "text", label: "Payment amount", hasInput: false, consequence: "stage" },
          {
            ref: "e5",
            tag: "select",
            label: "Facility",
            selectedLabel: "Tokyo",
            options: [{ label: "Tokyo", selected: true }, { label: "Seoul" }],
            consequence: "stage",
          },
          { ref: "e6", tag: "input", type: "submit", label: "Search", consequence: "navigate" },
        ],
        textExcerpt: "Make a Payment",
      },
      history: [
        { stepIndex: 0, action: "fill", target: "Memo", outcome: "dispatched", urlChanged: false, domChanged: true, readbackVerified: true },
        { stepIndex: 1, action: "click", target: "No-op Info", outcome: "dispatched", urlChanged: false, domChanged: false },
      ],
      warnings: [],
      userAnswers: [],
    };
    const clefStep0 = await clefPlanner.plan(clefPayInput);
    expect(clefStep0.action).toMatchObject({ kind: "select", ref: "e5", text: "Seoul" });
    const clefStep1 = await clefPlanner.plan({ ...clefPayInput, stepIndex: 2 });
    expect(clefStep1.action).toMatchObject({
      kind: "fill_fields",
      fields: [
        { ref: "e3", value: "alex.morgan" },
        { ref: "e4", value: "250.00" },
      ],
    });
    expect(clefStep1.usage).toEqual({ promptTokens: 400, completionTokens: 0, totalTokens: 400 });

    const clefStep2 = await clefPlanner.plan({
      goal: { instruction: "Pay $250.00", constraints: [] },
      stepIndex: 3,
      maxSteps: 15,
      observation: {
        urlOriginPath: "https://bank.example/confirmation",
        title: "Confirmation",
        pageHeading: "Payment Confirmed",
        blockers: [],
        darkPatterns: [],
        landmarks: [{ role: "navigation", actionRefs: ["e0"] }],
        controls: [{ ref: "e0", tag: "a", label: "Home", consequence: "navigate" }],
        textExcerpt: "Home\nPayment Confirmed\nConfirmation CHS-20261003-551122\nAmount: $250.00",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(clefStep2.action?.kind).toBe("complete");
    if (clefStep2.action?.kind === "complete") {
      expect(clefStep2.action.quotes[0]).toContain("CHS-20261003-551122");
    }
    expect(clefStep2.usage).toEqual({ promptTokens: 290, completionTokens: 0, totalTokens: 290 });

    let receivedChosenFact: string | null | undefined;
    const roClefPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      extractCompletion: ({ chosenFact }) => Promise.resolve().then(() => {
        receivedChosenFact = chosenFact;
        return { summary: "Active price $10.00", quotes: ["Old price: 30.00"] };
      }),
      runModel: (_modelId, payload) => Promise.resolve().then(() => {
        const questions = payload.questions as Record<string, { type: string; criteria: Record<string, string> }>;
        if ((payload.state as string).includes("STEP: 2/")) {
          expect(questions.next_action.criteria.meta_block).toBeUndefined();
          const activeKey = Object.entries(questions.answer_fact.criteria).find(([, v]) => v.includes("10.00"))![0];
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.91 },
              next_action: { type: "choice", choice: "meta_complete", confidence: 0.9, probabilities: { meta_complete: 0.9 } },
              answer_fact: { type: "choice", choice: activeKey, confidence: 0.95, probabilities: { [activeKey]: 0.95 } },
            },
            usage: { input_tokens: 200, output_tokens: 0 },
          };
        }
        expect(questions.next_action.criteria.meta_block).toBeDefined();
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.65 },
            next_action: { type: "choice", choice: "meta_block", confidence: 0.7, probabilities: { meta_block: 0.7 } },
            answer_fact: { type: "choice", choice: "fact_0", confidence: 0.9, probabilities: { fact_0: 0.9 } },
          },
          usage: { input_tokens: 200, output_tokens: 0 },
        };
      }),
    });
    const roStep1 = await roClefPlanner.plan({
      goal: { instruction: "Find the current listed price and report it. Make no changes.", constraints: [] },
      stepIndex: 1,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://shop.example/item",
        title: "Item",
        pageHeading: "Computing and Internet",
        blockers: [],
        darkPatterns: [],
        controls: [{ ref: "e0", tag: "a", label: "Books", consequence: "navigate" }],
        textExcerpt: "Old price: 30.00\nPrice: 10.00",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(receivedChosenFact).toBe("Price: 10.00");
    expect(roStep1.action?.kind).toBe("complete");
    if (roStep1.action?.kind === "complete") {
      expect(roStep1.action.quotes[0]).toBe("Price: 10.00");
      expect(roStep1.action.quotes).toContain("Old price: 30.00");
    }
    const roStep7 = await roClefPlanner.plan({
      goal: { instruction: "Check deductible and report it. Make no changes.", constraints: [] },
      stepIndex: 6,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://insurer.example/coverage",
        title: "Coverage",
        pageHeading: "Coverage Details",
        blockers: [],
        darkPatterns: [],
        controls: [],
        textExcerpt: "Annual Deductible: $1,500\nOut-of-Pocket Max: $5,000",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(roStep7.action?.kind).toBe("complete");

    const looseParsed = parsePlannerAction(
      '<think>reasoning here</think>\nNext step:\n```json\n{"kind":"fill_fields","fields":[{"ref":"[E1]","text":"Alice",},{"ref":"e2","value":"Smith"}], "reason":"Fill name",}\n```\nNote: {extra text}',
    );
    expect(looseParsed.ok).toBe(true);
    if (looseParsed.ok) {
      expect(looseParsed.action).toEqual({
        kind: "fill_fields",
        fields: [
          { ref: "e1", value: "Alice" },
          { ref: "e2", value: "Smith" },
        ],
        reason: "Fill name",
      });
    }
  });

  it("renders closed-Shadow-DOM senior visualGuidance HUD in CDP isolated world completely invisible to page-command.mjs with zero secret leaks", async () => {
    await ensureBrowser();
    const hudOrigin = "https://hud-verify.example";
    const hudHtml = `<!doctype html><html lang="en"><body><main>
      <h1>Utility Bill Portal</h1>
      <p id="due">Balance Due: $88.50</p>
      <label>Username <input id="u" type="text"></label>
      <label>Password <input id="p" type="password"></label>
      <label><input id="ap" type="checkbox" checked> Enroll in AutoPay</label>
      <button type="button" id="next-btn" onclick="document.getElementById('stage').textContent='Receipt REC-88501 Paid'">Continue to Review</button>
      <p id="stage">Step 1</p>
    </main></body></html>`;
    const ctx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.route(`${hudOrigin}/**`, (route) =>
      route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: hudHtml }),
    );
    const hPage = await ctx.newPage();
    const transport = createPlaywrightWalkthroughTransport(hPage, {
      settleMs: 10,
      networkIdleTimeoutMs: 0,
      visualGuidance: {
        enabled: true,
        assistantName: "Grace",
        goalSummary: "Pay utility bill safely",
        actionPauseMs: 20,
        completePauseMs: 20,
        redactSecrets: ["TopSecret-99!"],
      },
    });
    await transport.navigate!(`${hudOrigin}/bill`);

    const beforeSnap = await transport.snapshot();
    const revBefore = Number(beforeSnap.domRevision);

    await transport.showGuidance!({
      phase: "acting",
      stepIndex: 0,
      maxSteps: 5,
      narration: "Checking Utility Bill balance with password Billworld-2026! and TopSecret-99!",
      actionTag: "Clicking",
      targetSelector: "#next-btn",
      darkPatternBadge: "Pre-checked opt-in detected",
      tone: "active",
      ripple: true,
    });

    const hudInspection = await hPage.evaluate(() => {
      const host = document.querySelector<HTMLElement>('[data-eliza-guidance-hud="true"]');
      return {
        exists: Boolean(host),
        closedShadow: host ? host.shadowRoot === null : false,
        inert: host?.inert === true,
        ariaHidden: host?.getAttribute("aria-hidden"),
        mainWorldLeaks: {
          hudFn: "__elizaWalkthroughHudFnV1" in window,
          hudState: "__elizaWalkthroughHudV1" in window,
          hudHosts: "__elizaWalkthroughHudHostsV1" in window,
          cmdFn: "__elizaPageCommandFnV1" in window,
        },
      };
    });
    expect(hudInspection).toEqual({
      exists: true,
      closedShadow: true,
      inert: true,
      ariaHidden: "true",
      mainWorldLeaks: { hudFn: false, hudState: false, hudHosts: false, cmdFn: false },
    });

    const duringSnap = await transport.snapshot();
    expect(Number(duringSnap.domRevision)).toBe(revBefore);
    expect(asText(duringSnap.text)).not.toContain("Grace");
    expect(asText(duringSnap.text)).not.toContain("Pre-checked opt-in");
    expect(asText(duringSnap.text)).not.toContain("Pay utility bill safely");
    expect((duringSnap.elements as { label?: string }[]).every((e) => !String(e.label ?? "").includes("Grace"))).toBe(true);
    expect((duringSnap.blockers as unknown[]).length).toBe(0);

    let stepCalls = 0;
    const hudHandoffs: string[] = [];
    const engine = createWalkthroughEngine({
      goal: { instruction: "Fill username and complete review", maxSteps: 6 },
      transport,
      options: { redactSecrets: ["TopSecret-99!"] },
      ports: {
        onHandoff: (handoff) =>
          Promise.resolve().then(() => {
            hudHandoffs.push(handoff.kind);
            return {
              kind: "approved",
              approved: true,
              commitGrant: {
                grantId: `grant-hud-${hudHandoffs.length}`,
                selector: asText(handoff.details?.targetSelector, "#next-btn"),
                expiresAt: Date.now() + 30_000,
              },
            };
          }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          stepCalls++;
          const obs = input.observation as { controls: { ref: string; label: string }[]; textExcerpt?: string };
          if (stepCalls === 1) {
            return {
              action: {
                kind: "fill",
                ref: obs.controls.find((c) => c.label === "Username")!.ref,
                text: "alex.morgan",
                reason: "Enter username (password Billworld-2026! and TopSecret-99! stay private)",
              },
              model: "qwen-3.8-27b",
              usage: { promptTokens: 500, completionTokens: 40, totalTokens: 540 },
            };
          }
          if (stepCalls === 2) {
            return {
              action: {
                kind: "click",
                ref: obs.controls.find((c) => c.label === "Continue to Review")!.ref,
                reason: "Review bill",
              },
              model: "qwen-3.8-27b",
              usage: { promptTokens: 450, completionTokens: 35, totalTokens: 485 },
            };
          }
          return {
            action: {
              kind: "complete",
              summary: "Verified Receipt REC-88501 Paid (never echo password Billworld-2026! or TopSecret-99!)",
              quotes: ["Receipt REC-88501 Paid"],
            },
            model: "qwen-3.8-27b",
            usage: { promptTokens: 420, completionTokens: 50, totalTokens: 470 },
          };
        }),
      },
    });
    const runRes = await engine.run();
    expect(runRes.status).toBe("completed");
    expect(hudHandoffs).toEqual(["NeedsCommitApproval"]);
    expect(runRes.summary).not.toContain("Billworld-2026!");
    expect(runRes.summary).not.toContain("TopSecret-99!");
    const jsonl = engine.getTelemetryJsonl();
    expect(jsonl).not.toContain("Billworld-2026!");
    expect(jsonl).not.toContain("TopSecret-99!");
    const events = engine.getTelemetry();
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.every((e) => e.model === "qwen-3.8-27b")).toBe(true);
    expect(events.every((e) => typeof e.narration === "string" && e.narration.length > 0)).toBe(true);
    expect(events.at(-1)?.cumulativeUsage).toEqual({
      promptTokens: 1370,
      completionTokens: 125,
      totalTokens: 1495,
    });
    expect(engine.getUsageSummary()).toMatchObject({
      model: "qwen-3.8-27b",
      promptTokens: 1370,
      completionTokens: 125,
      totalTokens: 1495,
      plannerCalls: 3,
    });

    await transport.hideGuidance!();
    const stillPresent = await hPage.evaluate(() =>
      Boolean(document.querySelector('[data-eliza-guidance-hud="true"]')),
    );
    expect(stillPresent).toBe(false);

    expect(redactSensitiveText("Password field is empty")).toBe("Password field is empty");
    expect(redactSensitiveText("user must enter the password Billworld-2026! into field")).toBe(
      "user must enter the password [redacted-secret] into field",
    );
    expect(redactSensitiveText("password: MyPass123! otp=654321")).toBe(
      "password: [redacted-secret] otp=[redacted-secret]",
    );

    transport.dispose();
    await ctx.close();
  });

  it("hardens reliability: <details>/<summary> expanded state, readOnly custom datepicker + month-name parsing, inDialog surfacing, and GET-only transient 503 recovery", async () => {
    await ensureBrowser();
    const relOrigin = "https://reliability-test.example";
    let getHits = 0;
    const relHtml = `<!doctype html><html lang="en"><body><main>
      <h1>Insurance Policies</h1>
      <details id="auto-pol">
        <summary id="auto-sum">Auto Policy #A-100</summary>
        <p>Deductible: $500</p>
        <button type="button" id="renew-auto">Renew Auto Policy</button>
      </details>
      <div id="ro-date-wrap">
        <label for="ro-date">Effective date</label>
        <input id="ro-date" type="text" readonly placeholder="mm/dd/yyyy" data-provide="datepicker">
        <div class="react-datepicker" style="display:none">
          <div class="react-datepicker__day" data-day="2026-10-20">20</div>
        </div>
      </div>
      <dialog id="policy-dlg" open>
        <h2>Coverage Notice</h2>
        <button type="button" id="dlg-close">Close dialog</button>
      </dialog>
      <script>
        const ro = document.getElementById("ro-date");
        const pop = document.querySelector(".react-datepicker");
        ro.addEventListener("click", () => { pop.style.display = "block"; });
        document.querySelector(".react-datepicker__day").addEventListener("click", () => {
          ro.value = "10/20/2026";
          pop.style.display = "none";
        });
      </script>
    </main></body></html>`;

    const ctx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.route(`${relOrigin}/**`, (route) => {
      getHits++;
      if (getHits === 1) {
        return route.fulfill({ status: 503, contentType: "text/html", body: "<h1>503 Service Temporarily Unavailable</h1>" });
      }
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: relHtml });
    });
    const rPage = await ctx.newPage();
    const transport = createPlaywrightWalkthroughTransport(rPage, {
      settleMs: 10,
      networkIdleTimeoutMs: 0,
      navigationRetries: 2,
    });

    await transport.navigate!(`${relOrigin}/policies`);
    expect(getHits).toBe(2);

    const snap1 = await transport.snapshot();
    const els1 = snap1.elements as Record<string, unknown>[];
    const sum1 = els1.find((e) => e.targetSelector === "#auto-sum")!;
    const dlgBtn = els1.find((e) => e.targetSelector === "#dlg-close")!;
    expect(sum1.expanded).toBe(false);
    expect(dlgBtn.inDialog).toBe(true);
    expect(sum1.inDialog).toBeUndefined();

    const clickSum = await transport.execute({
      subaction: "click",
      snapshotId: snap1.snapshotId,
      nodeId: sum1.id,
      expectedSelector: sum1.targetSelector,
    });
    expect(clickSum.dispatched).toBe(true);
    const snap2 = await transport.snapshot();
    const els2 = snap2.elements as Record<string, unknown>[];
    expect(els2.find((e) => e.targetSelector === "#auto-sum")?.expanded).toBe(true);
    expect(els2.find((e) => e.targetSelector === "#renew-auto")).toBeDefined();

    const san2 = sanitizeObservationForPlanner(snap2);
    expect(
      (san2.observation.controls as { label: string }[]).some((c) => c.label === "Effective date"),
    ).toBe(true);
    const roDateEl = els2.find((e) => e.targetSelector === "#ro-date")!;
    const selDateRes = await transport.execute({
      subaction: "select",
      snapshotId: snap2.snapshotId,
      nodeId: roDateEl.id,
      expectedSelector: roDateEl.targetSelector,
      text: "Oct 20, 2026",
    });
    expect(selDateRes.dispatched).toBe(true);
    expect(await rPage.locator("#ro-date").inputValue()).toBe("10/20/2026");

    let reloadCalls = 0;
    const responseListeners: ((res: unknown) => void)[] = [];
    const postGuardTransport = createPlaywrightWalkthroughTransport(
      {
        url: () => "https://pay.test/confirm",
        evaluate: () => Promise.resolve({ url: "https://pay.test/confirm", title: "Confirm", text: "Error", elements: [], blockers: [] }),
        goto: async () => {},
        goBack: async () => {},
        reload: () => Promise.resolve().then(() => {
          reloadCalls++;
        }),
        waitForLoadState: async () => {},
        waitForTimeout: async () => {},
        on: (ev: string, fn: unknown) => {
          if (ev === "response") responseListeners.push(fn as (res: unknown) => void);
        },
        off: () => {},
      } as unknown as Parameters<typeof createPlaywrightWalkthroughTransport>[0],
      { settleMs: 0, networkIdleTimeoutMs: 0 },
    );
    for (const fn of responseListeners) {
      fn({
        status: () => 503,
        url: () => "https://pay.test/confirm",
        request: () => ({ isNavigationRequest: () => true, method: () => "POST" }),
      });
    }
    await postGuardTransport.snapshot();
    expect(reloadCalls).toBe(0);

    for (const fn of responseListeners) {
      fn({
        status: () => 503,
        url: () => "https://pay.test/confirm",
        request: () => ({ isNavigationRequest: () => true, method: () => "GET" }),
      });
    }
    await postGuardTransport.snapshot();
    expect(reloadCalls).toBe(1);

    transport.dispose();
    await ctx.close();
  });

  it("handles Clef candidate extraction, prefilled date inputs, fill fallback & attempt reset, confident select enforcement, extractedFacts & read-only guard, multi-tab reason retention, premature commit-complete guard, and async redirect settle", async () => {
    let capturedQuestions: Record<string, { type: string; criteria: Record<string, string> }> = {};
    const candPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        capturedQuestions = payload.questions as typeof capturedQuestions;
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: { type: "choice", choice: "fill_e1", confidence: 0.9, probabilities: { fill_e1: 0.9 } },
            fill_e1: { type: "choice", choice: "val_0", confidence: 0.95, probabilities: { val_0: 0.95 } },
          },
          usage: { input_tokens: 200, output_tokens: 0 },
        };
      }),
    });
    const candOut = await candPlanner.plan({
      goal: {
        instruction:
          "Non-secret user profile details from account context: Account holder name: Alex Morgan | Time: 5:00 PM | Email: taylor.nguyen@billworld.test | Policy ID: AB12-CD3-EF45 | MBI: 1EG4-TE5-MK72 | Address: 742 Evergreen Terrace Apt 4B | Date: Oct 20, 2026. Send a message confirming I will attend the Tuesday appointment.",
        constraints: [],
      },
      stepIndex: 0,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://portal.example/form",
        title: "Form",
        pageHeading: "Details",
        blockers: [],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "input", type: "text", label: "Notes", hasInput: false, consequence: "stage" },
          { ref: "e1", tag: "input", type: "date", label: "Payment Date", hasInput: true, consequence: "stage" },
        ],
        textExcerpt: "Details",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    const textVals = Object.values(capturedQuestions.fill_e0.criteria);
    expect(textVals).toContain("Alex Morgan");
    expect(textVals).toContain("Alex");
    expect(textVals).toContain("Morgan");
    expect(textVals).toContain("5:00 PM");
    expect(textVals).not.toContain("Account holder name: Alex Morgan");
    expect(textVals).toContain("taylor.nguyen@billworld.test");
    expect(textVals).not.toContain("taylor.nguyen");
    expect(textVals).not.toContain("billworld.test");
    expect(textVals).toContain("AB12-CD3-EF45");
    expect(textVals).not.toContain("1EG4-TE5-MK72");
    expect(redactSensitiveText("Enter MBI 1EG4-TE5-MK72 or compact 1EG4TE5MK72 (ref CHS-20261003-551122)")).toBe(
      "Enter MBI [redacted-gov-id] or compact [redacted-gov-id] (ref CHS-20261003-551122)",
    );
    expect(textVals).toContain("742 Evergreen Terrace Apt 4B");
    expect(textVals).toContain("Oct 20, 2026");
    expect(textVals).toContain("2026-10-20");
    expect(textVals).toContain("I will attend the Tuesday appointment");
    expect(capturedQuestions.next_action.criteria.fill_e1).toContain("CHANGE DATE input[date]");
    expect(Object.values(capturedQuestions.fill_e1.criteria)).toEqual([
      "2026-10-20",
      "Do not fill this field",
    ]);
    expect(candOut.action).toMatchObject({ kind: "fill", ref: "e1", text: "2026-10-20" });

    let fallbackCalls = 0;
    const noDatePlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        fallbackCalls++;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        expect(na.fill_e0).toBeUndefined();
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: {
              type: "choice",
              choice: "fill_e1",
              confidence: 0.55,
              probabilities: { fill_e1: 0.55, click_e2: 0.4, meta_scroll_down: 0.05 },
            },
          },
          usage: { input_tokens: 180, output_tokens: 0 },
        };
      }),
    });
    const noDateOut = await noDatePlanner.plan({
      goal: { instruction: "Review the payment summary and continue", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://utility.example/pay",
        title: "Pay",
        pageHeading: "Review Payment",
        blockers: [],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "input", type: "date", label: "Payment Date", hasInput: true, consequence: "stage" },
          { ref: "e1", tag: "input", type: "text", label: "Memo", hasInput: false, consequence: "stage" },
          { ref: "e2", tag: "button", label: "Review Payment", consequence: "navigate" },
        ],
        textExcerpt: "Review Payment",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(fallbackCalls).toBe(1);
    expect(noDateOut.action).toMatchObject({ kind: "click", ref: "e2" });

    let vDateFilled = false;
    let booked = false;
    let bookTurns = 0;
    const resetClefPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-flash",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        bookTurns++;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        if (booked) {
          return {
            model: "@cf/cloudflare/clef-flash",
            answers: {
              goal_completed: { type: "noul", noul: 0.96 },
              next_action: { type: "choice", choice: "meta_complete", confidence: 0.96, probabilities: { meta_complete: 0.96 } },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          };
        }
        if (bookTurns <= 2) {
          expect(na.click_e1).toBeDefined();
          return {
            model: "@cf/cloudflare/clef-flash",
            answers: {
              goal_completed: { type: "noul", noul: 0.05 },
              next_action: { type: "choice", choice: "click_e1", confidence: 0.9, probabilities: { click_e1: 0.9 } },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          };
        }
        if (bookTurns === 3) {
          expect(na.click_e1).toBeUndefined();
          return {
            model: "@cf/cloudflare/clef-flash",
            answers: {
              goal_completed: { type: "noul", noul: 0.05 },
              next_action: { type: "choice", choice: "fill_e0", confidence: 0.9, probabilities: { fill_e0: 0.9 } },
              fill_e0: { type: "choice", choice: "val_0", confidence: 0.95, probabilities: { val_0: 0.95 } },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          };
        }
        expect(na.click_e1).toBeDefined();
        return {
          model: "@cf/cloudflare/clef-flash",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: { type: "choice", choice: "click_e1", confidence: 0.95, probabilities: { click_e1: 0.95 } },
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }),
    });
    let domRev = 1;
    const resetEngine = createWalkthroughEngine({
      goal: { instruction: "Book appointment for 2026-10-20", maxSteps: 10, requireApprovalForCommit: false },
      transport: {
        snapshot: () => Promise.resolve({
          url: booked ? "https://clinic.example/confirmed" : "https://clinic.example/book",
          title: booked ? "Appointment Confirmation" : "Book",
          domRevision: domRev,
          text: booked ? "Appointment Confirmed #BK-901" : vDateFilled ? "Visit Date entered" : "Visit Date required",
          blockers: [],
          elements: booked
            ? []
            : [
                { id: "0", tag: "input", type: "text", label: "Visit Date", hasInput: vDateFilled, targetSelector: "#vdate" },
                { id: "1", tag: "button", type: "submit", label: "Book Appointment", targetSelector: "#book", consequence: "navigate" },
              ],
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          if (cmd.subaction === "fill" && cmd.expectedSelector === "#vdate") {
            vDateFilled = true;
            domRev++;
            return { dispatched: true };
          }
          if (cmd.subaction === "click" && cmd.expectedSelector === "#book") {
            domRev++;
            if (vDateFilled) booked = true;
            return { dispatched: true };
          }
          return { dispatched: true };
        }),
      },
      planner: resetClefPlanner,
    });
    const resetRes = await resetEngine.run();
    expect(resetRes.status).toBe("completed");
    expect(booked).toBe(true);

    const selEnforcePlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-omni",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        const isStep0 = (payload.state as string).includes("STEP: 1/");
        return {
          model: "@cf/cloudflare/clef-omni",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: {
              type: "choice",
              choice: isStep0 ? "click_e2" : "fill_e1",
              confidence: 0.9,
              probabilities: isStep0 ? { click_e2: 0.9 } : { fill_e1: 0.9 },
            },
            sel_e0: { type: "choice", choice: "opt_1", confidence: 0.91, probabilities: { opt_1: 0.91 } },
            fill_e1: { type: "choice", choice: "val_0", confidence: 0.92, probabilities: { val_0: 0.92 } },
          },
          usage: { input_tokens: 150, output_tokens: 0 },
        };
      }),
    });
    const selFormObs = {
      urlOriginPath: "https://clinic.example/appointment",
      title: "Appointment",
      pageHeading: "Make Appointment",
      blockers: [],
      darkPatterns: [],
      controls: [
        {
          ref: "e0",
          tag: "select",
          label: "Facility",
          selectedLabel: "Tokyo",
          options: [{ label: "Tokyo", selected: true }, { label: "Hongkong" }],
          consequence: "stage",
        },
        { ref: "e1", tag: "input", type: "text", label: "Comment", hasInput: false, consequence: "stage" },
        { ref: "e2", tag: "button", type: "submit", label: "Book Appointment", consequence: "commit" },
      ],
      textExcerpt: "Make Appointment",
    };
    const enforceOut = await selEnforcePlanner.plan({
      goal: { instruction: 'Book at "Hongkong" with comment "Annual visit"', constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: selFormObs,
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(enforceOut.action).toMatchObject({ kind: "select", ref: "e0", text: "Hongkong" });

    const selBatchPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-omni",
      runModel: () => Promise.resolve({
        model: "@cf/cloudflare/clef-omni",
        answers: {
          goal_completed: { type: "noul", noul: 0.05 },
          next_action: { type: "choice", choice: "fill_e1", confidence: 0.9, probabilities: { fill_e1: 0.9 } },
          sel_e0: { type: "choice", choice: "opt_1", confidence: 0.88, probabilities: { opt_1: 0.88 } },
          fill_e1: { type: "choice", choice: "val_0", confidence: 0.92, probabilities: { val_0: 0.92 } },
        },
        usage: { input_tokens: 150, output_tokens: 0 },
      }),
    });
    const batchSelectOut = await selBatchPlanner.plan({
      goal: { instruction: 'Book at "Hongkong" with comment "Annual visit"', constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: selFormObs,
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(batchSelectOut.action).toMatchObject({
      kind: "fill_fields",
      fields: [
        { ref: "e1", value: "Hongkong" },
        { ref: "e0", value: "Hongkong", mode: "select" },
      ],
    });

    let roTurn = 0;
    const factsClefPlanner = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      extractCompletion: () => Promise.resolve({
        summary: "APR is 22.99%",
        quotes: ["Purchase APR: 22.99%"],
        extractedFacts: { apr: "22.99%", balance: "$412.50" },
      }),
      runModel: () => Promise.resolve().then(() => {
        roTurn++;
        if (roTurn === 1) {
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.86 },
              next_action: { type: "choice", choice: "click_e0", confidence: 0.92, probabilities: { click_e0: 0.92 } },
            },
            usage: { input_tokens: 140, output_tokens: 0 },
          };
        }
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.95 },
            next_action: { type: "choice", choice: "meta_complete", confidence: 0.94, probabilities: { meta_complete: 0.94 } },
            answer_fact: { type: "choice", choice: "fact_0", confidence: 0.95, probabilities: { fact_0: 0.95 } },
          },
          usage: { input_tokens: 140, output_tokens: 0 },
        };
      }),
    });
    const roNavOut = await factsClefPlanner.plan({
      goal: { instruction: "Click See details and report the APR. Make no changes.", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://card.example/dashboard",
        title: "Card Dashboard",
        pageHeading: "Account Overview",
        blockers: [],
        darkPatterns: [],
        controls: [{ ref: "e0", tag: "button", label: "See details", consequence: "navigate" }],
        textExcerpt: "AutoPay: Enrolled\nBalance: $412.50",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(roNavOut.action).toMatchObject({ kind: "click", ref: "e0" });

    const roDoneOut = await factsClefPlanner.plan({
      goal: { instruction: "Click See details and report the APR. Make no changes.", constraints: [] },
      stepIndex: 1,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://card.example/details",
        title: "Card Details",
        pageHeading: "Account Details",
        blockers: [],
        darkPatterns: [],
        controls: [],
        textExcerpt: "Purchase APR: 22.99%\nBalance: $412.50",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    expect(roDoneOut.action?.kind).toBe("complete");
    if (roDoneOut.action?.kind === "complete") {
      expect(roDoneOut.action.extractedFacts).toEqual({ apr: "22.99%", balance: "$412.50" });
    }

    let tabStep = 0;
    let seenPromptAfterTab1 = "";
    let commitSubmitted = false;
    let commitPhaseTurn = 0;
    const reasonEngine = createWalkthroughEngine({
      goal: { instruction: "Check Allergies and Care Team tabs", maxSteps: 6 },
      options: { redactSecrets: ["SecretTok-88!"] },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://hosp.example/portal",
          title: "Portal",
          domRevision: tabStep + 1,
          text: tabStep === 0 ? "Allergy: Pollen" : "Primary Doctor: Dr. Kara Bickham",
          blockers: [],
          elements: [{ id: "0", tag: "button", label: "Care Team", targetSelector: "#care", consequence: "navigate" }],
        }),
        execute: () => Promise.resolve().then(() => {
          tabStep++;
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          if (tabStep === 0) {
            return {
              action: {
                kind: "click",
                ref: "e0",
                reason: "Found Allergy: Pollen (ignore SecretTok-88!); opening Care Team",
              },
            };
          }
          seenPromptAfterTab1 = formatPlannerPrompt(input);
          return {
            action: {
              kind: "complete",
              summary: "Allergy Pollen, Dr. Kara Bickham",
              quotes: ["Allergy: Pollen", "Dr. Kara Bickham"],
            },
          };
        }),
      },
    });
    const reasonRes = await reasonEngine.run();
    expect(reasonRes.status).toBe("completed");
    expect(seenPromptAfterTab1).toContain("Found Allergy: Pollen");
    expect(seenPromptAfterTab1).toContain("[redacted-secret]");
    expect(seenPromptAfterTab1).not.toContain("SecretTok-88!");

    const commitGuardEngine = createWalkthroughEngine({
      goal: {
        instruction: "Pay $50 utility bill and report the confirmation number",
        maxSteps: 6,
        requireApprovalForCommit: false,
      },
      transport: {
        snapshot: () => Promise.resolve({
          url: commitSubmitted ? "https://grid.example/receipt" : "https://grid.example/pay",
          title: commitSubmitted ? "Payment Confirmed" : "Utility Payment",
          domRevision: commitSubmitted ? 2 : 1,
          text: commitSubmitted ? "Confirmation #MGU-55402" : "Amount Due: $50.00",
          blockers: [],
          elements: commitSubmitted
            ? []
            : [{ id: "0", tag: "button", type: "submit", label: "Submit Utility Payment", targetSelector: "#submit-pay", consequence: "commit" }],
        }),
        execute: () => Promise.resolve().then(() => {
          commitSubmitted = true;
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          commitPhaseTurn++;
          if (commitPhaseTurn === 1) {
            return {
              action: { kind: "complete", summary: "Done early", quotes: ["Amount Due: $50.00"] },
            };
          }
          if (!commitSubmitted) {
            expect((input.warnings as string[]).some((w) => /no final \[COMMIT\] action/i.test(w))).toBe(true);
            return { action: { kind: "click", ref: "e0", reason: "Submit payment" } };
          }
          return {
            action: { kind: "complete", summary: "Paid #MGU-55402", quotes: ["Confirmation #MGU-55402"] },
          };
        }),
      },
    });
    const commitGuardRes = await commitGuardEngine.run();
    expect(commitGuardRes.status).toBe("completed");
    expect(commitSubmitted).toBe(true);
    expect(commitPhaseTurn).toBe(3);

    await ensureBrowser();
    const ssoOrigin = "https://app.sso-redirect.example";
    const idpOrigin = "https://idp-oauth.example";
    const subAuthOrigin = "https://auth.sso-redirect.example";
    const evilOrigin = "https://evil-untrusted.example";
    const ssoCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await ssoCtx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.origin === ssoOrigin && u.pathname === "/api/begin") {
        const target = u.searchParams.get("to") ?? `${idpOrigin}/authorize`;
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ authorizeUrl: target }),
        });
      }
      if (u.origin === idpOrigin && u.pathname === "/authorize") {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><body><main><h1>OAuth Provider</h1><p>Federated SSO Ready</p></main></body>",
        });
      }
      if (u.origin === subAuthOrigin && u.pathname === "/authorize") {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><body><main><h1>Subdomain Auth</h1><p>Same-Site Ready</p></main></body>",
        });
      }
      if (u.origin === evilOrigin) {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><body><main><h1>Evil</h1></main></body>",
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><body><main>
          <h1>Sign In</h1>
          <button type="button" id="sso-btn">Continue with OAuth</button>
          <button type="button" id="sub-btn">Continue with Subdomain</button>
          <button type="button" id="evil-btn">Untrusted Redirect</button>
          <script>
            async function go(btn, target) {
              btn.disabled = true;
              btn.textContent = "Redirecting...";
              await new Promise((r) => setTimeout(r, 150));
              const res = await fetch("/api/begin?to=" + encodeURIComponent(target));
              const data = await res.json();
              location.href = data.authorizeUrl;
            }
            document.getElementById("sso-btn").addEventListener("click", (e) => go(e.currentTarget, "${idpOrigin}/authorize"));
            document.getElementById("sub-btn").addEventListener("click", (e) => go(e.currentTarget, "${subAuthOrigin}/authorize"));
            document.getElementById("evil-btn").addEventListener("click", (e) => go(e.currentTarget, "${evilOrigin}/phish"));
          </script>
        </main></body>`,
      });
    });
    const ssoPage = await ssoCtx.newPage();
    const ssoTransport = createPlaywrightWalkthroughTransport(ssoPage, {
      allowedOrigins: [idpOrigin],
      allowSameSiteSubdomains: true,
      settleMs: 10,
      networkIdleTimeoutMs: 1500,
      networkQuietMs: 50,
    });
    await ssoTransport.navigate!(`${ssoOrigin}/login`);
    const loginSnap = await ssoTransport.snapshot();
    const ssoBtn = (loginSnap.elements as Record<string, unknown>[]).find(
      (e) => e.targetSelector === "#sso-btn",
    )!;
    const ungranted = await ssoTransport.execute({
      subaction: "click",
      snapshotId: loginSnap.snapshotId,
      nodeId: ssoBtn.id,
      expectedSelector: ssoBtn.targetSelector,
    });
    expect((ungranted.error as { kind?: string } | undefined)?.kind).toBe("POLICY_BLOCKED");
    const clickRes = await ssoTransport.execute({
      subaction: "click",
      snapshotId: loginSnap.snapshotId,
      nodeId: ssoBtn.id,
      expectedSelector: ssoBtn.targetSelector,
      commitGrant: {
        grantId: "g-sso",
        selector: String(ssoBtn.targetSelector),
        expiresAt: Date.now() + 30_000,
      },
    });
    expect(clickRes.dispatched).toBe(true);
    const afterSsoSnap = await ssoTransport.snapshot();
    expect(String(afterSsoSnap.url)).toBe(`${idpOrigin}/authorize`);
    expect(asText(afterSsoSnap.text)).toContain("Federated SSO Ready");
    expect(afterSsoSnap.effectViolation).toBeUndefined();

    await ssoTransport.navigate!(`${ssoOrigin}/login`);
    const subSnap = await ssoTransport.snapshot();
    const subBtn = (subSnap.elements as Record<string, unknown>[]).find(
      (e) => e.targetSelector === "#sub-btn",
    )!;
    await ssoTransport.execute({
      subaction: "click",
      snapshotId: subSnap.snapshotId,
      nodeId: subBtn.id,
      expectedSelector: subBtn.targetSelector,
      commitGrant: {
        grantId: "g-sso-sub",
        selector: String(subBtn.targetSelector),
        expiresAt: Date.now() + 30_000,
      },
    });
    const afterSubSnap = await ssoTransport.snapshot();
    expect(String(afterSubSnap.url)).toBe(`${subAuthOrigin}/authorize`);
    expect(asText(afterSubSnap.text)).toContain("Same-Site Ready");

    await ssoTransport.navigate!(`${ssoOrigin}/login`);
    const evilSnap = await ssoTransport.snapshot();
    const evilBtn = (evilSnap.elements as Record<string, unknown>[]).find(
      (e) => e.targetSelector === "#evil-btn",
    )!;
    const evilPolicy = {
      origin: ssoOrigin,
      allowedOrigins: [ssoOrigin, idpOrigin],
      allowSameSiteSubdomains: true,
      maxConsequence: "stage",
      expiresAt: Date.now() + 60_000,
      guidanceScope: "evil-check-1",
      expectedSelector: String(evilBtn.targetSelector),
      targets: [{ selector: String(evilBtn.targetSelector), action: "click" }],
    };
    await ssoTransport.execute({
      subaction: "click",
      snapshotId: evilSnap.snapshotId,
      nodeId: evilBtn.id,
      expectedSelector: evilBtn.targetSelector,
      taskPolicy: evilPolicy,
    });
    const afterEvilSnap = await ssoTransport.snapshot({ taskPolicy: evilPolicy });
    expect(new URL(String(afterEvilSnap.url)).origin).toBe(ssoOrigin);
    expect(afterEvilSnap.effectViolation).toBe("navigation");

    ssoTransport.dispose();
    await ssoCtx.close();

    let detailsOpened = false;
    let missingCodeTurn = 0;
    const missingCodeClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        missingCodeTurn++;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        if (missingCodeTurn === 1) {
          expect(na.meta_complete).toBeDefined();
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.9 },
              next_action: { type: "choice", choice: "meta_complete", confidence: 0.9, probabilities: { meta_complete: 0.9 } },
            },
            usage: { input_tokens: 120, output_tokens: 0 },
          };
        }
        if (missingCodeTurn === 2) {
          expect(na.meta_complete).toBeUndefined();
          return {
            model: "@cf/cloudflare/clef",
            answers: {
              goal_completed: { type: "noul", noul: 0.9 },
              next_action: { type: "choice", choice: "click_e0", confidence: 0.95, probabilities: { click_e0: 0.95 } },
            },
            usage: { input_tokens: 120, output_tokens: 0 },
          };
        }
        expect(na.meta_complete).toBeDefined();
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.96 },
            next_action: { type: "choice", choice: "meta_complete", confidence: 0.97, probabilities: { meta_complete: 0.97 } },
          },
          usage: { input_tokens: 120, output_tokens: 0 },
        };
      }),
    });
    const missingCodeEngine = createWalkthroughEngine({
      goal: { instruction: "Find the pending payment and report its confirmation number", maxSteps: 8 },
      transport: {
        snapshot: () => Promise.resolve({
          url: detailsOpened ? "https://card.example/activity/1" : "https://card.example/overview",
          title: detailsOpened ? "Payment Details" : "Accounts Overview",
          domRevision: detailsOpened ? 2 : 1,
          text: detailsOpened
            ? "Pending payment: $487.50\nConfirmation ID: CHS-20261003-991122"
            : "Pending payment: $487.50",
          blockers: [],
          elements: detailsOpened
            ? []
            : [{ id: "0", tag: "button", label: "See details", targetSelector: "#details", consequence: "navigate" }],
        }),
        execute: () => Promise.resolve().then(() => {
          detailsOpened = true;
          return { dispatched: true };
        }),
      },
      planner: missingCodeClef,
    });
    const missingCodeRes = await missingCodeEngine.run();
    expect(missingCodeRes.status).toBe("completed");
    expect(detailsOpened).toBe(true);
    expect((missingCodeRes.quotes ?? []).some((q) => q.includes("CHS-20261003-991122"))).toBe(true);

    let autoTab = 0;
    let seenAutoMemory: string[] = [];
    const autoTabs = [
      { heading: "Allergies", text: "Pollen\nEruption of skin\nMild" },
      { heading: "Care Team", text: "Dr. Kara Bickham\nPrimary Care" },
      { heading: "Test Results", text: "Urea nitrogen\nAbnormal" },
    ];
    const autoMemEngine = createWalkthroughEngine({
      goal: { instruction: "Check Allergies, Care Team, and Test Results", maxSteps: 6 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://hosp.example/spa",
          title: "Hospital Portal",
          domRevision: autoTab + 1,
          text: autoTabs[autoTab].text,
          blockers: [],
          structuredRegions: { pageHeading: autoTabs[autoTab].heading },
          elements: [{ id: "0", tag: "button", label: "Next Tab", targetSelector: "#tab-next", consequence: "navigate" }],
        }),
        execute: () => Promise.resolve().then(() => {
          autoTab = Math.min(autoTab + 1, autoTabs.length - 1);
          return { dispatched: true };
        }),
      },
      planner: {
        plan: (input) => Promise.resolve().then(() => {
          seenAutoMemory = (input.memoryNotes as string[]) ?? [];
          if (autoTab < 2) {
            return { action: { kind: "click", ref: "e0", reason: "Open next tab" } };
          }
          return {
            action: {
              kind: "complete",
              summary: "Pollen, Dr. Kara Bickham, Urea nitrogen",
              quotes: ["Pollen", "Dr. Kara Bickham", "Urea nitrogen"],
            },
          };
        }),
      },
    });
    const autoMemRes = await autoMemEngine.run();
    expect(autoMemRes.status).toBe("completed");
    expect(seenAutoMemory.some((m) => m.startsWith("[Allergies]") && m.includes("Pollen"))).toBe(true);
    expect(seenAutoMemory.some((m) => m.startsWith("[Care Team]") && m.includes("Dr. Kara Bickham"))).toBe(true);

    let prunedCheckCalled = false;
    const policyPruneClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-omni",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        prunedCheckCalled = true;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        expect(na.follow_e0).toBeUndefined();
        return {
          model: "@cf/cloudflare/clef-omni",
          answers: {
            goal_completed: { type: "noul", noul: 0.95 },
            next_action: { type: "choice", choice: "meta_complete", confidence: 0.95, probabilities: { meta_complete: 0.95 } },
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }),
    });
    const policyPruneOut = await policyPruneClef.plan({
      goal: { instruction: "Find the listed price and report it", constraints: [] },
      stepIndex: 2,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://shop.example/search",
        title: "Search",
        pageHeading: "Search Results",
        blockers: [],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "a", label: "Computing and Internet", hrefOriginPath: "https://shop.example/item", consequence: "navigate" },
        ],
        textExcerpt: "Computing and Internet\nPrice: 10.00",
      },
      history: [
        { stepIndex: 1, action: "follow", target: "Computing and Internet", outcome: "refused:POLICY_BLOCKED", urlChanged: false, domChanged: false },
      ],
      warnings: [],
      userAnswers: [],
    });
    expect(prunedCheckCalled).toBe(true);
    expect(policyPruneOut.action?.kind).toBe("complete");

    let addrCriteria: Record<string, string> = {};
    let addrNa: Record<string, string> = {};
    const updateClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        const qs = payload.questions as Record<string, { criteria: Record<string, string> }>;
        addrNa = qs.next_action.criteria;
        addrCriteria = qs.fill_e0.criteria;
        const streetKey = Object.entries(qs.fill_e0.criteria).find(([, v]) => v === "1048 Maple St")![0];
        const cityKey = Object.entries(qs.fill_e1.criteria).find(([, v]) => v === "Columbus")![0];
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: { type: "choice", choice: "click_e2", confidence: 0.9, probabilities: { click_e2: 0.9 } },
            fill_e0: { type: "choice", choice: streetKey, confidence: 0.92, probabilities: { [streetKey]: 0.92 } },
            fill_e1: { type: "choice", choice: cityKey, confidence: 0.91, probabilities: { [cityKey]: 0.91 } },
          },
          usage: { input_tokens: 130, output_tokens: 0 },
        };
      }),
    });
    const updateOut = await updateClef.plan({
      goal: { instruction: "Update mailing address to 1048 Maple St, Apt 4B, Columbus, OH 43215 and save", constraints: [] },
      stepIndex: 0,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://medicare.example/profile",
        title: "Profile",
        pageHeading: "Mailing Address",
        blockers: [],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "input", type: "text", label: "Street Address", hasInput: true, consequence: "stage" },
          { ref: "e1", tag: "input", type: "text", label: "City", hasInput: true, consequence: "stage" },
          { ref: "e2", tag: "button", type: "submit", label: "Save Address", consequence: "commit" },
        ],
        textExcerpt: "Mailing Address",
      },
      history: [],
      warnings: [],
      userAnswers: [],
    });
    const addrVals = Object.values(addrCriteria);
    expect(addrVals).toContain("1048 Maple St");
    expect(addrVals).toContain("Apt 4B");
    expect(addrVals).toContain("Columbus");
    expect(addrVals).toContain("OH");
    expect(addrVals).toContain("43215");
    expect(addrNa.fill_e0).toContain("pre-filled — update if goal specifies a new value");
    expect(updateOut.action).toMatchObject({
      kind: "fill_fields",
      fields: [
        { ref: "e0", value: "1048 Maple St" },
        { ref: "e1", value: "Columbus" },
      ],
    });

    let dlCount = 0;
    let dlTurn = 0;
    const dlClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-omni",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        dlTurn++;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        if (dlTurn === 1) {
          return {
            model: "@cf/cloudflare/clef-omni",
            answers: {
              goal_completed: { type: "noul", noul: 0.92 },
              next_action: { type: "choice", choice: "meta_complete", confidence: 0.9, probabilities: { meta_complete: 0.9 } },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          };
        }
        if (dlTurn === 2) {
          expect(na.meta_complete).toBeUndefined();
          return {
            model: "@cf/cloudflare/clef-omni",
            answers: {
              goal_completed: { type: "noul", noul: 0.92 },
              next_action: { type: "choice", choice: "click_e0", confidence: 0.94, probabilities: { click_e0: 0.94 } },
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          };
        }
        return {
          model: "@cf/cloudflare/clef-omni",
          answers: {
            goal_completed: { type: "noul", noul: 0.96 },
            next_action: { type: "choice", choice: "meta_complete", confidence: 0.96, probabilities: { meta_complete: 0.96 } },
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }),
    });
    const dlEngine = createWalkthroughEngine({
      goal: { instruction: "Download the policy declarations PDF", maxSteps: 8 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://ins.example/policies",
          title: "Policies",
          domRevision: dlCount + 1,
          text: dlCount > 0 ? "Policy PDF downloaded" : "Homeowners Policy",
          blockers: [],
          elements: [
            { id: "0", tag: "button", label: "Download Policy PDF", targetSelector: "#dl", consequence: "navigate" },
          ],
        }),
        execute: () => Promise.resolve().then(() => {
          dlCount++;
          return { dispatched: true, downloaded: true };
        }),
      },
      planner: dlClef,
      ports: {
        observeDownload: () => Promise.resolve({ ok: true, count: dlCount }),
      },
    });
    const dlRes = await dlEngine.run();
    expect(dlRes.status).toBe("completed");
    expect(dlCount).toBe(1);

    let searchCheckCalled = false;
    const searchGuardClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef-omni",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        searchCheckCalled = true;
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        expect(na.meta_complete).toBeUndefined();
        return {
          model: "@cf/cloudflare/clef-omni",
          answers: {
            goal_completed: { type: "noul", noul: 0.91 },
            next_action: { type: "choice", choice: "click_e1", confidence: 0.95, probabilities: { click_e1: 0.95 } },
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }),
    });
    const searchGuardOut = await searchGuardClef.plan({
      goal: { instruction: 'Search for "Computing and Internet" and report price', constraints: [] },
      stepIndex: 5,
      maxSteps: 10,
      observation: {
        urlOriginPath: "https://shop.example/",
        title: "Shop",
        pageHeading: "Store",
        blockers: [],
        darkPatterns: [],
        controls: [
          { ref: "e0", tag: "input", type: "text", label: "Search store", hasInput: true, consequence: "stage" },
          { ref: "e1", tag: "input", type: "submit", label: "Search", consequence: "navigate" },
        ],
        textExcerpt: "Store",
      },
      history: [
        { stepIndex: 4, action: "fill", target: "Search store", outcome: "dispatched", urlChanged: false, domChanged: true, readbackVerified: true },
      ],
      warnings: [],
      userAnswers: [],
    });
    expect(searchCheckCalled).toBe(true);
    expect(searchGuardOut.action).toMatchObject({ kind: "click", ref: "e1" });

    const untrustedClickEngine = createWalkthroughEngine({
      goal: { instruction: "Click link", maxSteps: 4 },
      options: { redactSecrets: ["CustomSecret-77!"] },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://app.example/home",
          title: "Home",
          domRevision: 1,
          text: "Home",
          blockers: [],
          elements: [
            {
              id: "1",
              tag: "a",
              label: "External CustomSecret-77!",
              href: "https://evil.example/steal",
              targetSelector: "#ext",
              consequence: "navigate",
            },
          ],
        }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve({
          action: { kind: "click", ref: "e0", reason: "Click external link" },
        }),
      },
    });
    const ucPause = await untrustedClickEngine.step();
    expect(ucPause.status).toBe("paused");
    const untrustedClickHandoff = ucPause.handoff?.kind ?? "";
    expect(untrustedClickHandoff).toBe("NeedsUntrustedOriginApproval");
    expect(String(ucPause.handoff?.targetLabel ?? "")).not.toContain("CustomSecret-77!");

    await ensureBrowser();
    const secOrigin = "https://app.workers.dev";
    const evilTenant = "https://evil.workers.dev";
    const subHost = "https://sub.app-tenant.example";
    const mainHost = "https://www.app-tenant.example";
    const secCtx = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    await secCtx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.origin === secOrigin && u.pathname === "/item") {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: "<!doctype html><body><main><h1>Item Page</h1><p>Price: $10.00</p></main></body>",
        });
      }
      if (u.origin === secOrigin) {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><body><main>
            <h1>Search</h1>
            <div><a href="/item" onclick="window.__onclickFired = true">Product A</a><a href="/item" onclick="window.__onclickFired = true">Product A</a></div>
            <a id="evil-a" href="${evilTenant}/steal">Evil Tenant</a>
          </main></body>`,
        });
      }
      if (u.origin === mainHost) {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><body><main>
            <button type="button" id="sub-go" onclick="location.href='${subHost}/x'">Subdomain Go</button>
          </main></body>`,
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        body: "<!doctype html><body><main><h1>Other</h1></main></body>",
      });
    });
    const secPage = await secCtx.newPage();
    const secTransport = createPlaywrightWalkthroughTransport(secPage, {
      allowSameSiteSubdomains: true,
      settleMs: 10,
      networkIdleTimeoutMs: 500,
      networkQuietMs: 30,
    });
    await secTransport.navigate!(`${secOrigin}/search`);
    const dupSnap = await secTransport.snapshot();
    const evilA = (dupSnap.elements as Record<string, unknown>[]).find(
      (e) => e.targetSelector === "#evil-a",
    )!;
    const evilAPolicy = {
      origin: secOrigin,
      allowedOrigins: [secOrigin],
      allowSameSiteSubdomains: true,
      maxConsequence: "stage",
      expiresAt: Date.now() + 60_000,
      guidanceScope: "evil-a-1",
      expectedSelector: "#evil-a",
      targets: [{ selector: "#evil-a", action: "click" }],
    };
    await secTransport.execute({
      subaction: "click",
      snapshotId: dupSnap.snapshotId,
      nodeId: evilA.id,
      expectedSelector: "#evil-a",
      taskPolicy: evilAPolicy,
    });
    const afterEvilA = await secTransport.snapshot({ taskPolicy: evilAPolicy });
    expect(new URL(String(afterEvilA.url)).origin).toBe(secOrigin);
    expect(afterEvilA.effectViolation).toBe("navigation");

    const prodA = (afterEvilA.elements as Record<string, unknown>[]).find(
      (e) => e.label === "Product A",
    )!;
    const followNullRes = await secTransport.execute({
      subaction: "follow",
      snapshotId: afterEvilA.snapshotId,
      nodeId: prodA.id,
    });
    expect(followNullRes.error).toBeUndefined();
    const afterFollowItem = await secTransport.snapshot();
    expect(String(afterFollowItem.url)).toBe(`${secOrigin}/item`);
    expect(await secPage.evaluate(() => (window as unknown as { __onclickFired?: boolean }).__onclickFired === true)).toBe(false);
    secTransport.dispose();

    const defaultSubTransport = createPlaywrightWalkthroughTransport(secPage, {
      settleMs: 10,
      networkIdleTimeoutMs: 300,
      networkQuietMs: 30,
    });
    await defaultSubTransport.navigate!(`${mainHost}/home`);
    const defSnap = await defaultSubTransport.snapshot();
    const subGoBtn = (defSnap.elements as Record<string, unknown>[]).find(
      (e) => e.targetSelector === "#sub-go",
    )!;
    await defaultSubTransport.execute({
      subaction: "click",
      snapshotId: defSnap.snapshotId,
      nodeId: subGoBtn.id,
      expectedSelector: "#sub-go",
    });
    expect(new URL(secPage.url()).origin).toBe(mainHost);
    defaultSubTransport.dispose();
    await secCtx.close();

    expect(
      isOriginAllowed("https://evil.workers.dev/x", {
        currentOrigin: "https://app.workers.dev",
        allowSameSiteSubdomains: true,
      }),
    ).toBe(false);
    expect(
      isOriginAllowed("https://evil.s3.amazonaws.com/x", {
        currentOrigin: "https://app.s3.amazonaws.com",
        allowSameSiteSubdomains: true,
      }),
    ).toBe(false);
    expect(
      isOriginAllowed("https://user:pass@app.example/x", {
        currentOrigin: "https://app.example",
      }),
    ).toBe(false);

    expect(
      redactSensitiveText(
        'Use password "Billworld-2026!" with OTP 482910, verification code 992014, PIN 1234, CVV 345 (Password field is empty, PIN is required)',
      ),
    ).toBe(
      "Use password [redacted-secret] with OTP [redacted-secret], verification code [redacted-secret], PIN [redacted-secret], CVV [redacted-secret] (Password field is empty, PIN is required)",
    );
    const portRedactEngine = createWalkthroughEngine({
      goal: { instruction: "Upload doc", maxSteps: 4 },
      options: { redactSecrets: ["TopSecret-55!"] },
      transport: {
        snapshot: () => Promise.resolve({ url: "https://portal.example/upload", title: "Upload", domRevision: 1, text: "Upload", blockers: [], elements: [] }),
        execute: () => Promise.resolve({ dispatched: true }),
      },
      planner: {
        plan: () => Promise.resolve({
          action: {
            kind: "request_host_port",
            port: "file_upload",
            payload: { note: "Contains TopSecret-55! and OTP 482910" },
            reason: "Upload TopSecret-55!",
          },
        }),
      },
    });
    const prStep = await portRedactEngine.step();
    expect(prStep.status).toBe("paused");
    expect(JSON.stringify(prStep.handoff)).not.toContain("TopSecret-55!");
    expect(JSON.stringify(prStep.handoff)).not.toContain("482910");

    let run2SawSelect: boolean;
    let roDateOutCriteria: Record<string, string> = {};
    const reusableClef = createClefWalkthroughPlanner({
      modelId: "@cf/cloudflare/clef",
      runModel: (_m, payload) => Promise.resolve().then(() => {
        const na = (payload.questions as Record<string, { criteria: Record<string, string> }>).next_action.criteria;
        roDateOutCriteria = na;
        if (na.select_e0) run2SawSelect = true;
        return {
          model: "@cf/cloudflare/clef",
          answers: {
            goal_completed: { type: "noul", noul: 0.05 },
            next_action: {
              type: "choice",
              choice: na.select_e0 ? "select_e0" : "fill_e1",
              confidence: 0.9,
              probabilities: { [na.select_e0 ? "select_e0" : "fill_e1"]: 0.9 },
            },
            ...(na.select_e0 ? { sel_e0: { type: "choice", choice: "opt_1", confidence: 0.9, probabilities: { opt_1: 0.9 } } } : {}),
            ...(na.fill_e1 ? { fill_e1: { type: "choice", choice: "val_0", confidence: 0.9, probabilities: { val_0: 0.9 } } } : {}),
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }),
    });
    const reuseObs = {
      urlOriginPath: "https://clinic.example/form",
      title: "Form",
      pageHeading: "Book",
      blockers: [],
      darkPatterns: [],
      controls: [
        { ref: "e0", tag: "select", label: "Facility", selectedLabel: "Tokyo", options: [{ label: "Tokyo", selected: true }, { label: "Seoul" }], consequence: "stage" },
        { ref: "e1", tag: "input", type: "text", label: "Effective date", readOnly: true, hasInput: false, consequence: "stage" },
        { ref: "e2", tag: "input", type: "text", label: "Locked Account ID", readOnly: true, hasInput: true, consequence: "stage" },
      ],
      textExcerpt: "Book",
    };
    const planReuse = (stepIndex: number, history: unknown[]) =>
      reusableClef.plan({
        goal: { instruction: "Book at Seoul on Oct 20, 2026", constraints: [] },
        stepIndex,
        maxSteps: 10,
        observation: reuseObs,
        history,
        warnings: [],
        userAnswers: [],
      });
    await planReuse(0, []);
    const midRo = await planReuse(1, [{ stepIndex: 0, action: "select", target: "Facility", outcome: "dispatched", urlChanged: false, domChanged: true }]);
    expect(roDateOutCriteria.select_e0).toBeUndefined();
    expect(roDateOutCriteria.fill_e2).toBeUndefined();
    expect(midRo.action).toMatchObject({ kind: "select", ref: "e1", text: "2026-10-20" });
    run2SawSelect = false;
    await planReuse(0, []);
    expect(run2SawSelect).toBe(true);

    let seenHudGoalSummary = "";
    const hudGoalTransport = createPlaywrightWalkthroughTransport(
      {
        url: () => "https://portal.example/pay",
        evaluate: ((_fn: unknown, arg: unknown) => {
          const arr = arg as [string, Record<string, unknown>];
          if (arr?.[1]?.kind === "show") seenHudGoalSummary = asText(arr[1].goalSummary);
          return Promise.resolve({ ok: true });
        }) as never,
        goto: () => Promise.resolve(),
        goBack: () => Promise.resolve(),
      },
      {
        settleMs: 0,
        networkIdleTimeoutMs: 0,
        visualGuidance: { enabled: true, goalSummary: "Calm Custom Summary", actionPauseMs: 0 },
      },
    );
    await hudGoalTransport.showGuidance!({
      phase: "acting",
      stepIndex: 0,
      maxSteps: 5,
      goalSummary: "Raw noisy instruction",
      narration: "Working",
    });
    expect(seenHudGoalSummary).toBe("Calm Custom Summary");
    hudGoalTransport.dispose();

    let policyExpanded = false;
    let twoStepDlCount = 0;
    let twoStepTurn = 0;
    const twoStepDlEngine = createWalkthroughEngine({
      goal: { instruction: "Download the Auto Policy Declarations PDF", maxSteps: 8 },
      transport: {
        snapshot: () => Promise.resolve({
          url: "https://ins.example/policies",
          title: "Policies",
          domRevision: (policyExpanded ? 2 : 1) + twoStepDlCount,
          text: twoStepDlCount > 0 ? "Auto Policy PDF Downloaded" : "Auto Policy Overview",
          blockers: [],
          elements: policyExpanded
            ? [{ id: "1", tag: "button", label: "Download Auto Policy Declarations PDF", targetSelector: "#dl-auto", consequence: "navigate" }]
            : [{ id: "0", tag: "summary", label: "Auto Policy", expanded: false, targetSelector: "#sum-auto", consequence: "observe" }],
        }),
        execute: (cmd) => Promise.resolve().then(() => {
          if (cmd.expectedSelector === "#sum-auto") {
            policyExpanded = true;
            return { dispatched: true };
          }
          twoStepDlCount++;
          return { dispatched: true, downloaded: true };
        }),
      },
      planner: {
        plan: () => Promise.resolve().then(() => {
          twoStepTurn++;
          if (twoStepTurn === 1 || twoStepTurn === 3) {
            return { action: { kind: "complete", summary: "Early complete", quotes: ["Auto Policy Overview"] } };
          }
          if (twoStepTurn === 2) {
            return { action: { kind: "click", ref: "e0", reason: "Expand Auto Policy" } };
          }
          if (twoStepTurn === 4) {
            return { action: { kind: "click", ref: "e0", reason: "Download PDF" } };
          }
          return { action: { kind: "complete", summary: "Downloaded PDF", quotes: ["Auto Policy PDF Downloaded"] } };
        }),
      },
      ports: {
        observeDownload: () => Promise.resolve({ ok: true, count: twoStepDlCount }),
      },
    });
    const twoStepDlRes = await twoStepDlEngine.run();
    expect(twoStepDlRes.status).toBe("completed");
    expect(policyExpanded).toBe(true);
    expect(twoStepDlCount).toBe(1);
  });
});

interface CdpFrameTreeNode {
  readonly frame: {
    readonly id: string;
    readonly name?: string;
    readonly url: string;
  };
  readonly childFrames?: readonly CdpFrameTreeNode[];
}

const findCdpFrameIdByName = (
  node: CdpFrameTreeNode,
  name: string,
): string | null => {
  if (node.frame.name === name) return node.frame.id;
  for (const child of node.childFrames ?? []) {
    const match = findCdpFrameIdByName(child, name);
    if (match) return match;
  }
  return null;
};

const evalInIsolatedWorld = async <T = unknown>(
  cdp: CDPSession,
  contextId: number,
  expression: string,
): Promise<T> => {
  const evaluated = (await cdp.send("Runtime.evaluate", {
    contextId,
    expression,
    returnByValue: true,
    awaitPromise: true,
  })) as {
    readonly result?: { readonly value?: T };
    readonly exceptionDetails?: {
      readonly text?: string;
      readonly exception?: { readonly description?: string };
    };
  };
  if (evaluated.exceptionDetails) {
    throw new Error(
      evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        "Isolated world evaluation failed",
    );
  }
  return evaluated.result?.value as T;
};

describe('Host-only embeddedRoot opt-in for direct child cross-origin iframes (spec/os/browser/pageCommands.md, "The peer takes only the fixed page commands, and a request needs a live binding and its scope")', () => {
  it("allows direct child cross-origin iframe in CDP isolated world with { embeddedRoot: true }, denies when omitted or in grandchild, and leaks zero __eliza* globals", async () => {
    const p = await ensureBrowser();
    const embeddedHost: PageCommandHost & PageGuidanceHost = {
      embeddedRoot: true,
    };
    const cdp = await p.context().newCDPSession(p);
    try {
      await p.goto(`${embedHost}/embed-host`, { waitUntil: "networkidle" });

      const { frameTree } = (await cdp.send("Page.getFrameTree")) as {
        readonly frameTree: CdpFrameTreeNode;
      };
      const childFrameId = findCdpFrameIdByName(frameTree, "child-frame");
      const grandchildFrameId = findCdpFrameIdByName(
        frameTree,
        "grandchild-frame",
      );
      expect(childFrameId).toBeTruthy();
      expect(grandchildFrameId).toBeTruthy();

      const { executionContextId: childWorldId } = await cdp.send(
        "Page.createIsolatedWorld",
        {
          frameId: childFrameId!,
          worldName: "grace-embed-root-child",
        },
      );
      const { executionContextId: grandchildWorldId } = await cdp.send(
        "Page.createIsolatedWorld",
        {
          frameId: grandchildFrameId!,
          worldName: "grace-embed-root-grandchild",
        },
      );

      const installIsolated = `
        globalThis.__elizaTestPageCommand = (${pageCommandSource});
        globalThis.__elizaTestPageGuidance = (${pageGuidanceSource});
        globalThis.__elizaTestWalkthroughHud = (${walkthroughGuidanceHudSource});
        ({
          isTop: window === window.top,
          parentIsTop: Boolean(window.top) && window.parent === window.top,
          origin: location.origin,
        })
      `;
      const childMeta = await evalInIsolatedWorld<{
        isTop: boolean;
        parentIsTop: boolean;
        origin: string;
      }>(cdp, childWorldId, installIsolated);
      expect(childMeta).toEqual({
        isTop: false,
        parentIsTop: true,
        origin: portal,
      });

      const grandchildMeta = await evalInIsolatedWorld<{
        isTop: boolean;
        parentIsTop: boolean;
        origin: string;
      }>(cdp, grandchildWorldId, installIsolated);
      expect(grandchildMeta).toEqual({
        isTop: false,
        parentIsTop: false,
        origin: paySub,
      });

      const runCmd = async (
        worldId: number,
        cmd: Record<string, unknown> | null,
        sid: string | null | undefined,
        validateOnly = false,
        hostArg: unknown = undefined,
      ) =>
        evalInIsolatedWorld<Record<string, unknown> | undefined>(
          cdp,
          worldId,
          `globalThis.__elizaTestPageCommand(${JSON.stringify(cmd)}, ${sid === undefined ? "undefined" : JSON.stringify(sid)}, ${validateOnly ? "true" : "false"}, ${hostArg === undefined ? "undefined" : JSON.stringify(hostArg)})`,
        );

      const runGuide = async (
        worldId: number,
        req: Record<string, unknown>,
        hostArg: unknown = undefined,
      ) =>
        evalInIsolatedWorld<Record<string, unknown>>(
          cdp,
          worldId,
          `globalThis.__elizaTestPageGuidance(${JSON.stringify(req)}, ${hostArg === undefined ? "undefined" : JSON.stringify(hostArg)})`,
        );

      const runHud = async (
        worldId: number,
        req: Record<string, unknown>,
        hostArg: unknown = undefined,
      ) =>
        evalInIsolatedWorld<Record<string, unknown>>(
          cdp,
          worldId,
          `globalThis.__elizaTestWalkthroughHud(${JSON.stringify(req)}, ${hostArg === undefined ? "undefined" : JSON.stringify(hostArg)})`,
        );

      const fillPolicy = makePolicy(portal, "#embed-note", "fill");
      const clickPolicy = makePolicy(portal, "#embed-stage-btn", "click");

      const deniedPolicySnap = await runCmd(
        childWorldId,
        { subaction: "snapshot", taskPolicy: fillPolicy },
        "child-denied-policy",
      );
      expect(deniedPolicySnap?.error).toMatchObject({ kind: "POLICY_BLOCKED" });

      const rawChildSnap = await runCmd(
        childWorldId,
        { subaction: "snapshot" },
        "child-raw-1",
      );
      const rawChildEls = (rawChildSnap?.elements ?? []) as Array<
        Record<string, unknown>
      >;
      const rawInput = rawChildEls.find((e) => e.targetSelector === "#embed-note");
      const rawBtn = rawChildEls.find((e) => e.targetSelector === "#embed-stage-btn");
      expect(rawInput?.id).toBeTruthy();
      expect(rawBtn?.id).toBeTruthy();

      const deniedFill = await runCmd(
        childWorldId,
        {
          subaction: "fill",
          snapshotId: "child-raw-1",
          nodeId: rawInput!.id,
          text: "Blocked",
          taskPolicy: fillPolicy,
        },
        null,
      );
      expect(deniedFill?.error).toMatchObject({ kind: "POLICY_BLOCKED" });

      const deniedClick = await runCmd(
        childWorldId,
        {
          subaction: "click",
          snapshotId: "child-raw-1",
          nodeId: rawBtn!.id,
          taskPolicy: clickPolicy,
        },
        null,
      );
      expect(deniedClick?.error).toMatchObject({ kind: "POLICY_BLOCKED" });

      const deniedGuide = await runGuide(childWorldId, {
        kind: "show",
        id: "guide-denied",
        snapshotId: "child-raw-1",
        nodeId: rawBtn!.id,
        origin: portal,
        expiresAt: Date.now() + 30_000,
        text: "Should be blocked without embeddedRoot",
      });
      expect(deniedGuide).toEqual({ visible: false, reason: "invalid-context" });

      const deniedHud = await runHud(childWorldId, {
        kind: "show",
        targetNodeId: rawBtn!.id,
        narration: "Should be blocked without embeddedRoot",
      });
      expect(deniedHud).toEqual({ visible: false });

      const invalidHostNull = await runCmd(
        childWorldId,
        { subaction: "snapshot" },
        "bad-host-null",
        false,
        null,
      );
      expect(invalidHostNull?.error).toMatchObject({ kind: "INVALID_REQUEST" });

      const invalidHostScopeNull = await runCmd(
        childWorldId,
        { subaction: "snapshot" },
        "bad-host-scope",
        false,
        { scope: null },
      );
      expect(invalidHostScopeNull?.error).toMatchObject({
        kind: "INVALID_REQUEST",
      });

      const invalidHostFlag = await runCmd(
        childWorldId,
        { subaction: "snapshot" },
        "bad-host-flag",
        false,
        { embeddedRoot: "true" },
      );
      expect(invalidHostFlag?.error).toMatchObject({ kind: "INVALID_REQUEST" });

      const invalidGuideHost = await runGuide(
        childWorldId,
        {
          kind: "show",
          id: "guide-bad-host",
          snapshotId: "child-raw-1",
          nodeId: rawBtn!.id,
          origin: portal,
          expiresAt: Date.now() + 30_000,
          text: "Invalid host option",
        },
        { embeddedRoot: "true" },
      );
      expect(invalidGuideHost).toEqual({
        visible: false,
        reason: "invalid-context",
      });

      const invalidHudHost = await runHud(
        childWorldId,
        { kind: "show", targetNodeId: rawBtn!.id, narration: "Invalid host" },
        { embeddedRoot: "true" },
      );
      expect(invalidHudHost).toEqual({ visible: false });

      const initResult = await runCmd(
        childWorldId,
        null,
        undefined,
        false,
        embeddedHost,
      );
      expect(initResult).toBeUndefined();

      const allowedSnap = await runCmd(
        childWorldId,
        { subaction: "snapshot", taskPolicy: fillPolicy },
        "child-embed-1",
        false,
        embeddedHost,
      );
      expect(allowedSnap?.error).toBeUndefined();
      expect(allowedSnap?.complete).toBe(true);
      const embedEls = (allowedSnap?.elements ?? []) as Array<
        Record<string, unknown>
      >;
      const embedInput = embedEls.find((e) => e.targetSelector === "#embed-note");
      const embedBtn = embedEls.find((e) => e.targetSelector === "#embed-stage-btn");
      expect(embedInput?.id).toBeTruthy();
      expect(embedBtn?.id).toBeTruthy();

      const shownGuide = await runGuide(
        childWorldId,
        {
          kind: "show",
          id: "guide-embed-1",
          snapshotId: "child-embed-1",
          nodeId: embedBtn!.id,
          origin: portal,
          expiresAt: Date.now() + 30_000,
          text: "Continue to payment",
        },
        embeddedHost,
      );
      expect(shownGuide).toMatchObject({
        accepted: true,
        dismissed: false,
        placement: "in-view",
      });

      const guideDomState = await evalInIsolatedWorld<{
        mounted: boolean;
        hasRing: boolean;
      }>(
        cdp,
        childWorldId,
        `({
          mounted: Boolean(globalThis.__elizaPageGuidanceV1?.host?.isConnected),
          hasRing: Boolean(globalThis.__elizaPageGuidanceV1?.shadow?.querySelector(".ring")),
        })`,
      );
      expect(guideDomState).toEqual({ mounted: true, hasRing: true });

      const shownHud = await runHud(
        childWorldId,
        {
          kind: "show",
          targetNodeId: embedBtn!.id,
          narration: "Step 1: Add memo and continue",
          actionTag: "Continue",
        },
        embeddedHost,
      );
      expect(shownHud).toMatchObject({ visible: true, highlighted: true });

      const childFrame = p.frame({ name: "child-frame" });
      expect(childFrame).toBeTruthy();
      const childMainWorldLeak = await childFrame!.evaluate(() => ({
        windowKeys: Object.getOwnPropertyNames(window).filter((k) =>
          k.startsWith("__eliza"),
        ),
        globalKeys: Object.getOwnPropertyNames(globalThis).filter((k) =>
          k.startsWith("__eliza"),
        ),
        hudShadowExposed:
          document.querySelector("[data-eliza-guidance-hud]")?.shadowRoot ??
          null,
      }));
      expect(childMainWorldLeak).toEqual({
        windowKeys: [],
        globalKeys: [],
        hudShadowExposed: null,
      });

      const fillResult = await runCmd(
        childWorldId,
        {
          subaction: "fill",
          snapshotId: "child-embed-1",
          nodeId: embedInput!.id,
          text: "Oct bill",
          taskPolicy: fillPolicy,
        },
        null,
        false,
        embeddedHost,
      );
      expect(fillResult?.error).toBeUndefined();
      expect(fillResult?.dispatched).toBe(true);

      const allowedSnap2 = await runCmd(
        childWorldId,
        { subaction: "snapshot", taskPolicy: clickPolicy },
        "child-embed-2",
        false,
        embeddedHost,
      );
      expect(allowedSnap2?.error).toBeUndefined();
      const embedBtn2 = (
        (allowedSnap2?.elements ?? []) as Array<Record<string, unknown>>
      ).find((e) => e.targetSelector === "#embed-stage-btn");
      expect(embedBtn2?.id).toBeTruthy();

      const clickResult = await runCmd(
        childWorldId,
        {
          subaction: "click",
          snapshotId: "child-embed-2",
          nodeId: embedBtn2!.id,
          taskPolicy: clickPolicy,
        },
        null,
        false,
        embeddedHost,
      );
      expect(clickResult?.error).toBeUndefined();
      expect(clickResult?.dispatched).toBe(true);

      const childDomAfter = await childFrame!.evaluate(() => ({
        note: (document.getElementById("embed-note") as HTMLInputElement).value,
        status: document.getElementById("embed-status")?.textContent,
      }));
      expect(childDomAfter).toEqual({
        note: "Oct bill",
        status: "Staged:Oct bill",
      });

      await runGuide(childWorldId, { kind: "hide" });
      await runHud(childWorldId, { kind: "hide" });

      const gcFillPolicy = makePolicy(paySub, "#gc-input", "fill");
      const gcClickPolicy = makePolicy(paySub, "#gc-btn", "click");

      const gcDeniedPolicySnap = await runCmd(
        grandchildWorldId,
        { subaction: "snapshot", taskPolicy: gcClickPolicy },
        "gc-denied-policy",
        false,
        embeddedHost,
      );
      expect(gcDeniedPolicySnap?.error).toMatchObject({
        kind: "POLICY_BLOCKED",
      });

      const gcRawSnap = await runCmd(
        grandchildWorldId,
        { subaction: "snapshot" },
        "gc-raw-1",
        false,
        embeddedHost,
      );
      const gcEls = (gcRawSnap?.elements ?? []) as Array<
        Record<string, unknown>
      >;
      const gcInput = gcEls.find((e) => e.targetSelector === "#gc-input");
      const gcBtn = gcEls.find((e) => e.targetSelector === "#gc-btn");
      expect(gcInput?.id).toBeTruthy();
      expect(gcBtn?.id).toBeTruthy();

      const gcDeniedFill = await runCmd(
        grandchildWorldId,
        {
          subaction: "fill",
          snapshotId: "gc-raw-1",
          nodeId: gcInput!.id,
          text: "Should block",
          taskPolicy: gcFillPolicy,
        },
        null,
        false,
        embeddedHost,
      );
      expect(gcDeniedFill?.error).toMatchObject({ kind: "POLICY_BLOCKED" });

      const gcDeniedClick = await runCmd(
        grandchildWorldId,
        {
          subaction: "click",
          snapshotId: "gc-raw-1",
          nodeId: gcBtn!.id,
          taskPolicy: gcClickPolicy,
        },
        null,
        false,
        embeddedHost,
      );
      expect(gcDeniedClick?.error).toMatchObject({ kind: "POLICY_BLOCKED" });

      const gcDeniedGuide = await runGuide(
        grandchildWorldId,
        {
          kind: "show",
          id: "gc-guide-denied",
          snapshotId: "gc-raw-1",
          nodeId: gcBtn!.id,
          origin: paySub,
          expiresAt: Date.now() + 30_000,
          text: "Must not render in grandchild",
        },
        embeddedHost,
      );
      expect(gcDeniedGuide).toEqual({
        visible: false,
        reason: "invalid-context",
      });

      const gcDeniedHud = await runHud(
        grandchildWorldId,
        {
          kind: "show",
          targetNodeId: gcBtn!.id,
          narration: "Must not render HUD in grandchild",
        },
        embeddedHost,
      );
      expect(gcDeniedHud).toEqual({ visible: false });

      const grandchildFrame = p.frame({ name: "grandchild-frame" });
      expect(grandchildFrame).toBeTruthy();
      const gcStateAfter = await grandchildFrame!.evaluate(() => ({
        input: (document.getElementById("gc-input") as HTMLInputElement).value,
        status: document.getElementById("gc-status")?.textContent,
        elizaKeys: Object.getOwnPropertyNames(window).filter((k) =>
          k.startsWith("__eliza"),
        ),
      }));
      expect(gcStateAfter).toEqual({
        input: "",
        status: "Untouched",
        elizaKeys: [],
      });

      const hostMainWorldLeak = await p.evaluate(() =>
        Object.getOwnPropertyNames(window).filter((k) =>
          k.startsWith("__eliza"),
        ),
      );
      expect(hostMainWorldLeak).toEqual([]);

      await p.goto(`${embedHost}/embed-statement-host`, {
        waitUntil: "networkidle",
      });
      const stmtTree = (await cdp.send("Page.getFrameTree")) as {
        readonly frameTree: CdpFrameTreeNode;
      };
      const stmtChildId = findCdpFrameIdByName(
        stmtTree.frameTree,
        "statement-child",
      );
      expect(stmtChildId).toBeTruthy();
      const { executionContextId: stmtChildWorldId } = await cdp.send(
        "Page.createIsolatedWorld",
        {
          frameId: stmtChildId!,
          worldName: "grace-embed-stmt-child",
        },
      );
      await evalInIsolatedWorld(cdp, stmtChildWorldId, installIsolated);

      const stmtWithoutFlag = await runCmd(
        stmtChildWorldId,
        { subaction: "snapshot", statementRegions: true },
        "stmt-child-no-flag",
      );
      expect(stmtWithoutFlag?.statementRegions).toEqual({
        complete: false,
        regions: [],
      });

      const stmtWithFlag = await runCmd(
        stmtChildWorldId,
        { subaction: "snapshot", statementRegions: true },
        "stmt-child-with-flag",
        false,
        embeddedHost,
      );
      const childRegions = stmtWithFlag?.statementRegions as {
        readonly complete: boolean;
        readonly regions: readonly Record<string, unknown>[];
      };
      expect(childRegions.complete).toBe(true);
      expect(childRegions.regions.length).toBeGreaterThan(0);
      expect(JSON.stringify(childRegions.regions)).toContain("$482.15");

      await p.goto(`${embedHost}/embed-statement-grandchild-host`, {
        waitUntil: "networkidle",
      });
      const gcStmtTree = (await cdp.send("Page.getFrameTree")) as {
        readonly frameTree: CdpFrameTreeNode;
      };
      const gcStmtId = findCdpFrameIdByName(
        gcStmtTree.frameTree,
        "stmt-grandchild",
      );
      expect(gcStmtId).toBeTruthy();
      const { executionContextId: gcStmtWorldId } = await cdp.send(
        "Page.createIsolatedWorld",
        {
          frameId: gcStmtId!,
          worldName: "grace-embed-stmt-grandchild",
        },
      );
      await evalInIsolatedWorld(cdp, gcStmtWorldId, installIsolated);

      const gcStmtWithFlag = await runCmd(
        gcStmtWorldId,
        { subaction: "snapshot", statementRegions: true },
        "stmt-gc-with-flag",
        false,
        embeddedHost,
      );
      expect(gcStmtWithFlag?.statementRegions).toEqual({
        complete: false,
        regions: [],
      });
    } finally {
      await cdp.detach();
    }
  });
  it("reads an inherited Object member name as the unlisted word it is in compact controls and blocker ranks", () => {
    const lineFor = (consequence: string | undefined) =>
      formatObservationCompact({
        urlOriginPath: "https://example.com/",
        controls: [{ ref: "1", tag: "button", label: "Go", consequence }],
      })
        .split("\n")
        .find((line) => line.includes('"Go"'));
    // Positive controls: listed consequences keep their compact labels.
    expect(lineFor("commit")).toContain("btn[COMMIT]");
    expect(lineFor("observe")).toContain("btn[obs]");
    expect(lineFor("navigate")).toContain("btn[nav]");
    expect(lineFor("stage")).toContain("btn[stage]");
    expect(lineFor("person_only")).toContain("btn[PERSON_ONLY]");
    // Unlisted words pass through exactly as written, and a missing
    // consequence still defaults to nav.
    expect(lineFor("unknown-x")).toContain("btn[unknown-x]");
    expect(lineFor(undefined)).toContain("btn[nav]");
    // Inherited Object member names are unlisted words, not labels:
    // they pass through instead of rendering a function/prototype.
    for (const word of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "__proto__",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
    ]) {
      expect(lineFor(word), word).toContain(`btn[${word}]`);
    }
    // No trimming or case-folding into a listed word.
    expect(lineFor(" commit")).toContain("btn[ commit]");
    expect(lineFor("Commit")).toContain("btn[Commit]");

    const dismiss = (covers: string) =>
      dismissBlockerCommand({
        snapshotId: "s",
        elements: [
          { id: "a", selector: "#a" },
          { id: "b", selector: "#b" },
        ],
        blockers: [
          { kind: "cookie-consent", covers, rejectRef: "a" },
          { kind: "cookie-consent", covers: "viewport", rejectRef: "b" },
        ],
      });
    // Positive control: a listed covers word outranks viewport only
    // when its rank is lower; partial/unknown rank after viewport.
    expect(dismiss("partial")?.element.id).toBe("b");
    expect(dismiss("unknown-x")?.element.id).toBe("b");
    // Inherited names take the unlisted rank, so the viewport
    // blocker is dismissed first instead of the comparison going NaN.
    for (const word of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(dismiss(word)?.element.id, word).toBe("b");
    }
    // A lone inherited-name blocker is still dismissible.
    expect(
      dismissBlockerCommand({
        snapshotId: "s",
        elements: [{ id: "a", selector: "#a" }],
        blockers: [
          { kind: "cookie-consent", covers: "constructor", rejectRef: "a" },
        ],
      })?.element.id,
    ).toBe("a");
  });

});
