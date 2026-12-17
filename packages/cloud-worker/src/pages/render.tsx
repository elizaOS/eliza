// spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"; spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CheckoutOutcome } from "./CheckoutOutcome.tsx";
import { forwardScript, pageFile, pageSlots, type PageTemplate } from "./forward-script.vibe";
import { ReturnToApp } from "./ReturnToApp.tsx";

export function pageText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function pageCss(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

const documentOf = (css: string, title: string, body: ReactNode, script: boolean): string =>
  "<!doctype html>" +
  renderToStaticMarkup(
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="no-referrer" />
        <title>{pageText(title)}</title>
        {/* eslint-disable-next-line @eslint-react/dom-no-dangerously-set-innerhtml -- the page ships its own fixed stylesheet inline */}
        <style dangerouslySetInnerHTML={{ __html: css }} />
      </head>
      <body>
        {body}
        {/* eslint-disable-next-line @eslint-react/dom-no-dangerously-set-innerhtml -- the page ships its own fixed forwarding script inline */}
        {script && <script dangerouslySetInnerHTML={{ __html: forwardScript }} />}
      </body>
    </html>,
  );

const pages: ReadonlyArray<readonly [PageTemplate, (css: string) => string]> = [
  [
    { kind: "returnToApp", purpose: "SignInPurpose" },
    (css) => documentOf(css, `Return to ${pageText(pageSlots.displayName)}`, <ReturnToApp deploymentName={pageText(pageSlots.deploymentName)} displayName={pageText(pageSlots.displayName)} action={{ kind: "open", purpose: pageText(pageSlots.purpose) as typeof pageSlots.purpose, intentHref: pageText(pageSlots.intentHref) }} />, true),
  ],
  [
    { kind: "returnToAppConnected" },
    (css) => documentOf(css, "Connected", <ReturnToApp deploymentName={pageText(pageSlots.deploymentName)} displayName={pageText(pageSlots.displayName)} action={{ kind: "none" }} />, true),
  ],
  [
    { kind: "checkoutOutcome", outcome: "paid" },
    (css) => documentOf(css, "Check the subscription", <CheckoutOutcome deploymentName={pageText(pageSlots.deploymentName)} outcome="paid" />, false),
  ],
  [
    { kind: "checkoutOutcome", outcome: "canceled" },
    (css) => documentOf(css, "Checkout closed", <CheckoutOutcome deploymentName={pageText(pageSlots.deploymentName)} outcome="canceled" />, false),
  ],
];

export const renderPages = (css: string): ReadonlyArray<{ fileName: string; source: string }> => {
  const seen = new Set<string>()
  const rendered: Array<{ fileName: string; source: string }> = []
  for (const [template, render] of pages) {
    const fileName = pageText(pageFile(template)).replace(/\\/g, "/").replace(/^\.?\//, "").toLowerCase()
    if (!fileName) continue
    if (seen.has(fileName)) throw new Error(`duplicate page ${fileName}`)
    seen.add(fileName)
    rendered.push({ fileName, source: render(pageCss(css)) })
  }
  return rendered
}
