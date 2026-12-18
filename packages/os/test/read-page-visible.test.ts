// spec/os/browser/surface/commands.md, "Reading needs the shown, loaded page, and a paused page is never driven or observed"
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, describe, expect, it } from "vitest";

const readPageSource = readFileSync(
  new URL("../android/browser-surface/resources/read-page.js", import.meta.url),
  "utf8",
);
const portal = "https://secure.portal.example";

let browser: Browser | undefined;
let page: Page;

async function ensureBrowser(): Promise<Page> {
  if (!browser) {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.route(/^https:\/\/[a-z0-9.-]+\.example\//, (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html lang="en"><head><title>Visible Text</title>
          <style>[hidden].shown { display: block; }</style></head><body>
          <div data-note="a >>> b">hello-quoted</div>
          <div hidden class="shown">shown-hidden</div>
          <div hidden>really-hidden</div>
          <shadow-host></shadow-host>
          <div contenteditable="true">editable-secret
            <span contenteditable="false">readable-island</span></div>
          <div id="plain" contenteditable="plaintext-only">plain-text</div>
          <script>
            customElements.define("shadow-host", class extends HTMLElement {
              connectedCallback() {
                const shadow = this.attachShadow({ mode: "open" });
                shadow.innerHTML = "shadow-direct <span>shadow-inner</span>";
              }
            });
          </script></body></html>`,
      }),
    );
    page = await context.newPage();
  }
  return page;
}

afterAll(async () => {
  await browser?.close();
});

type ReadResult = { text?: string; error?: string };

describe("Android read-page.js reads the page text the user sees", () => {
  it("honours quoted >>> selectors, CSS-visible hidden, shadow-root text and editable islands", async () => {
    const p = await ensureBrowser();
    await p.goto(`${portal}/read-page-visible-test`);
    const read = (selector?: string) =>
      p.evaluate<ReadResult, { source: string; selector?: string }>(
        ({ source, selector: wanted }) =>
          // The native hosts evaluate this resource as a function expression.
          (eval(`(${source})`) as (s?: string) => ReadResult)(wanted),
        { source: readPageSource, selector },
      );

    expect((await read('[data-note="a >>> b"]')).text).toBe("hello-quoted");

    const all = await read();
    expect(all.text).toContain("shown-hidden");
    expect(all.text).not.toContain("really-hidden");
    expect(all.text).toContain("shadow-direct");
    expect(all.text).toContain("shadow-inner");
    expect(all.text).toContain("readable-island");
    expect(all.text).not.toContain("editable-secret");
    expect(all.text).not.toContain("plain-text");

    expect((await read('[contenteditable="false"]')).text).toBe("readable-island");
    expect((await read("#plain")).error).toBe(
      "The requested element is not readable visible page text.",
    );
  });
});
