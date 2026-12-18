// spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"
import { PageShell } from "./PageShell.tsx";

export type CheckoutOutcomeProps = {
  deploymentName: string;
  outcome: "paid" | "canceled";
};

export function checkoutOutcomeText(outcome: string): "paid" | "canceled" {
  const spelled = outcome.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim().toLowerCase().replace(/[\s_-]+/g, "-");
  return spelled === "paid" || spelled === "success" || spelled === "succeeded" ? "paid" : "canceled";
}

export function CheckoutOutcome({ deploymentName, outcome }: CheckoutOutcomeProps) {
  switch (checkoutOutcomeText(outcome)) {
    case "paid":
      return (
        <PageShell title="Check the subscription" deploymentName={deploymentName}>
          <p data-story='spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"' data-quint="payerOutcome">
            You can close this page. {deploymentName} shows the subscription once the payment is verified.
          </p>
        </PageShell>
      );
    case "canceled":
      return (
        <PageShell title="Checkout closed" deploymentName={deploymentName}>
          <p data-story='spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"' data-quint="payerOutcome">
            Return to {deploymentName} to check the subscription or try again. You can close this page.
          </p>
        </PageShell>
      );
  }
}
