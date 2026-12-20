import { expect, test } from "vitest";
import { cnFor } from "../src/lib/cn.ts";

const merge = cnFor({
  text: { body: "1rem" }, weight: { strong: "650" }, leading: { prose: "1.7" }, tracking: { caps: "0.08em" }, z: { overlay: "40" },
  rounded: { pill: "9999px" }, shadow: { card: "0 1px 2px" }, blur: { glass: "12px" }, animate: { blink: "blink 1s infinite" },
  motion: { duration: { fast: "100ms", slow: "300ms" }, ease: { standard: "cubic-bezier(0.4, 0, 0.2, 1)" } },
  gradient: { sky: "linear-gradient(red, blue)", dusk: "linear-gradient(blue, red)" }, dropShadow: { lift: "0 8px 18px black" },
  focus: { width: "3px", offset: "2px" },
});
const cases: [string[], string][] = [
  [["font-bold", "font-strong"], "font-strong"],
  [["z-10", "z-overlay"], "z-overlay"],
  [["leading-6", "leading-prose"], "leading-prose"],
  [["tracking-tight", "tracking-caps"], "tracking-caps"],
  [["rounded-md", "rounded-pill"], "rounded-pill"],
  [["blur-sm", "blur-glass"], "blur-glass"],
  [["animate-spin", "animate-blink"], "animate-blink"],
  [["text-sm", "text-body"], "text-body"],
  [["text-body", "text-primary"], "text-body text-primary"],
  [["shadow-card", "shadow-primary"], "shadow-card shadow-primary"],
  [["duration-150", "duration-fast"], "duration-fast"],
  [["duration-fast", "duration-slow"], "duration-slow"],
  [["ease-in", "ease-standard"], "ease-standard"],
  [["duration-fast", "ease-standard"], "duration-fast ease-standard"],
  [["bg-primary", "bg-gradient-sky"], "bg-primary bg-gradient-sky"],
  [["bg-gradient-sky", "bg-gradient-dusk"], "bg-gradient-dusk"],
  [["bg-linear-to-r", "bg-gradient-sky"], "bg-gradient-sky"],
  [["drop-shadow-sm", "drop-shadow-lift"], "drop-shadow-lift"],
  [["drop-shadow-lift", "shadow-card"], "drop-shadow-lift shadow-card"],
  [["p-4", "pt-safe-top"], "p-4 pt-safe-top"],
  [["pt-4", "pt-safe-top"], "pt-safe-top"],
  [["outline-primary", "outline-focus"], "outline-primary outline-focus"],
  [["outline-2", "outline-focus"], "outline-focus"],
  [["outline-offset-2", "outline-offset-focus"], "outline-offset-focus"],
];

test("a token of a scale replaces Tailwind's own class of that scale, and a size never replaces a color", () => {
  for (const [inputs, merged] of cases) expect(merge(...inputs), inputs.join(" ")).toBe(merged);
});
