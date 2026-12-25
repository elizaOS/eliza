// spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"
import type { ComponentMeta } from "vibestack/stories";
import type { ReturnToAppProps } from "./ReturnToApp.tsx";

// eslint-disable-next-line no-control-regex -- same class as returnActionKind: C0/C1 controls and invisible format characters
export function returnMetaText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function returnActionKind(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase()
}

export function returnAction(action: { kind: string; purpose?: string; intentHref?: string }): ReturnToAppProps["action"] {
  const purpose = returnMetaText(action.purpose ?? "")
  const intentHref = returnMetaText(action.intentHref ?? "")
  // An open action needs a visible purpose and href; anything else is the
  // connected fallback rather than a link with a blank purpose.
  return returnActionKind(action.kind) === "open" && purpose !== "" && intentHref !== ""
    ? { kind: "open", purpose, intentHref }
    : { kind: "none" }
}

export const meta: ComponentMeta<ReturnToAppProps> = {
  args: {
    deploymentName: returnMetaText("Example Cloud"),
    displayName: returnMetaText("Example App"),
    action: returnAction({ kind: "open", purpose: "SignInPurpose", intentHref: "intent://www.example.test/app/auth#Intent;scheme=https;package=test.example.app;end" }),
  },
  examples: {
    [returnMetaText("Billing")]: { action: returnAction({ kind: "open", purpose: "BillingPurpose", intentHref: "intent://www.example.test/app/billing#Intent;scheme=https;package=test.example.app;end" }) },
    [returnMetaText("Connected")]: { action: returnAction({ kind: "none" }) },
  },
};
