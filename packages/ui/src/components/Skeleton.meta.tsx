import type { ComponentMeta } from "vibestack/stories";
import type { SkeletonProps } from "./Skeleton.tsx";

export const meta: ComponentMeta<SkeletonProps> = {
  args: { className: "h-4 w-48" },
  examples: {
    Line: { className: "h-4 w-64" },
    Avatar: { className: "size-10 rounded-full" },
    Card: { className: "h-24 w-72" },
  },
};
