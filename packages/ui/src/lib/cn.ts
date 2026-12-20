import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";
import tokens from "@repo/design-system/tokens.json" with { type: "json" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export const cnFor = (groups: Record<string, unknown>) => {
  const names = (group: string) => Object.keys(groups[group] ?? {});
  const nested = (group: string, key: string) => {
    const inner = groups[group];
    const value = isRecord(inner) ? inner[key] : undefined;
    return isRecord(value) ? Object.keys(value) : [];
  };
  const focus = isRecord(groups.focus) ? groups.focus : {};
  const twMerge = extendTailwindMerge({
    extend: {
      theme: {
        text: names("text"), radius: names("rounded"), shadow: names("shadow"), blur: names("blur"), animate: names("animate"),
        "font-weight": names("weight"), leading: names("leading"), tracking: names("tracking"), ease: nested("motion", "ease"),
        "drop-shadow": names("dropShadow"), spacing: ["safe-top", "safe-bottom", "safe-left", "safe-right"],
      },
      classGroups: {
        z: [{ z: names("z") }], duration: [{ duration: nested("motion", "duration") }],
        "bg-image": [{ bg: [{ gradient: names("gradient") }] }],
        ...(focus.width !== undefined ? { "outline-width": ["outline-focus"] } : {}),
        ...(focus.offset !== undefined ? { "outline-offset": ["outline-offset-focus"] } : {}),
      },
    },
  });
  return (...inputs: ClassValue[]) => twMerge(clsx(inputs));
};

export const cn = cnFor(tokens);

export const focusRing = "outline-none focus-visible:ring-2 focus-visible:ring-ring";
