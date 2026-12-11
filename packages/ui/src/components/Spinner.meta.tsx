import { expect, within } from "storybook/test";
import type { ComponentMeta } from "vibestack/stories";
import type { SpinnerProps } from "./Spinner.tsx";

export const meta: ComponentMeta<SpinnerProps> = {
  args: { label: "Loading" },
  examples: {
    Small: { size: "sm", label: "Syncing" },
    Medium: { size: "md", label: "Loading" },
    Large: { size: "lg", label: "Building" },
  },
  play: {
    Small: ({ canvasElement }: { canvasElement: HTMLElement }) => expect(within(canvasElement).getByRole("status", { name: "Syncing" })).toBeTruthy(),
    Large: ({ canvasElement }: { canvasElement: HTMLElement }) => expect(within(canvasElement).getByRole("status", { name: "Building" })).toBeTruthy(),
  },
};
