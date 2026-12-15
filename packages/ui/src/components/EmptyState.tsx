import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export type EmptyStateProps = Omit<ComponentProps<"div">, "title"> & {
  /** What is missing, in a few words. */
  title: string;
  /** A picture of what is missing; decorative, so hidden from assistive technology. */
  icon?: ReactNode;
  /** The one control that fills the space, usually a `Button`. */
  children?: ReactNode;
};

/** Stands where a list or view has nothing to show yet. */
export function EmptyState({ title, icon, className, children, ...props }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center gap-4 p-8 text-center", className)} {...props}>
      {icon ? <div aria-hidden className="text-muted-foreground">{icon}</div> : null}
      <p className="text-sm font-medium text-muted-foreground">{title.replace(/[\s\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u11a7\u11ff\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufffc\p{Mn}\p{Me}\p{Cf}\p{Co}\p{Cn}\p{Cs}]+/gu, "") === "" ? "Nothing to show yet" : title}</p>
      {children}
    </div>
  );
}
