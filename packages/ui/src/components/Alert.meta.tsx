import { expect, within } from "storybook/test";
import type { ComponentMeta } from "vibestack/stories";
import type { AlertProps } from "./Alert.tsx";

export const meta: ComponentMeta<AlertProps> = {
  args: { children: "Saved changes to the workspace." },
  examples: {
    Info: { variant: "info", children: "Indexing files in the background." },
    Ok: { variant: "ok", children: "Deployment finished." },
    Warn: { variant: "warn", children: "Disk space is running low." },
    Destructive: { variant: "destructive", children: "Cannot connect to the host." },
  },
  play: {
    Info: ({ canvasElement }: { canvasElement: HTMLElement }) => expect(within(canvasElement).getByRole("status")).toBeTruthy(),
    Warn: ({ canvasElement }: { canvasElement: HTMLElement }) => expect(within(canvasElement).getByRole("alert")).toBeTruthy(),
    Destructive: ({ canvasElement }: { canvasElement: HTMLElement }) => expect(within(canvasElement).getByRole("alert")).toBeTruthy(),
  },
};
