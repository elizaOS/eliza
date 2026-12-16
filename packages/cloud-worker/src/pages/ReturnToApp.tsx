// spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"
import { Button } from "@repo/ui";
import { PageShell } from "./PageShell.tsx";

export type ReturnToAppProps = {
  deploymentName: string;
  displayName: string;
  action: { kind: "open"; purpose: string; intentHref: string } | { kind: "none" };
};

export function returnActionKind(kind: string): string {
  return kind.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim().toLowerCase().replace(/_/g, "-")
}

function returnText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function ReturnToApp({ deploymentName, displayName, action }: ReturnToAppProps) {
  deploymentName = returnText(deploymentName)
  displayName = returnText(displayName)
  switch (returnActionKind(action.kind)) {
    case "open":
      return (
        <PageShell title={`Return to ${displayName}`} deploymentName={deploymentName}>
          <p>{displayName} did not open by itself, so nothing was finished here. Return to {displayName} to continue.</p>
          <p className="text-sm text-muted-foreground">
            If this keeps happening, open Android Settings, then Apps, {displayName}, Open by default, and allow it to open its supported links.
          </p>
          <Button asChild size="lg">
            <a id="open" data-purpose={returnText((action as { purpose: string }).purpose)} href={returnText((action as { intentHref: string }).intentHref)}
              data-story='spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"' data-quint="pageOffers">
              Return to {displayName}
            </a>
          </Button>
        </PageShell>
      );
    case "none":
    default:
      return (
        <PageShell title="Connected" deploymentName={deploymentName}>
          <p data-story='spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"' data-quint="connectedOnCloud">
            The connection is finished. Return to {displayName} to continue. You can close this page.
          </p>
        </PageShell>
      );
  }
}
