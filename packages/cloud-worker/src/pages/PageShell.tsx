// spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"; spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"
import type { ReactNode } from "react";
import { Card } from "@repo/ui";

export type PageShellProps = {
  title: string;
  deploymentName: string;
  children: ReactNode;
};

export function pageShellText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function pageShellTitle(title: string, deploymentName: string): string {
  return pageShellText(title) || pageShellText(deploymentName) || "Eliza"
}

export function PageShell({ title, deploymentName, children }: PageShellProps) {
  const deployment = pageShellText(deploymentName)
  return (
    <main className="grid min-h-dvh place-items-center bg-background p-6 text-foreground">
      <Card className="w-full max-w-md text-center">
        <h1 className="text-xl leading-none font-semibold">{pageShellTitle(title, deploymentName)}</h1>
        {children}
        {deployment ? <p className="text-sm text-muted-foreground">{deployment}</p> : null}
      </Card>
    </main>
  );
}
