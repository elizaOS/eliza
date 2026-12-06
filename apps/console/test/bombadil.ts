// spec/console/index.md, "The log keeps the newest 50 reports"; spec/console/index.md, "The launch token leaves the console server only in the launch frame and the proxied bearer"
import { always } from "@antithesishq/bombadil";
import { extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const logWithinLimit = extract(({ document }) => {
  const list = document.querySelector<HTMLOListElement>('ol[aria-label="Changes"]');
  return list === null || list.querySelectorAll("li").length <= 50;
});

const statusHeaderValid = extract(({ document }) => {
  const heading = document.querySelector("main header h1");
  if (heading === null) return true;
  const text = (heading.textContent ?? "").trim();
  return text === "Connecting" || text === "Restarting" || text === "Down" || /^Epoch \d+$/.test(text);
});

const noDisabledPressedButton = extract(({ document }) => {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Plugins"] button')];
  return buttons.every((button) => !button.disabled || button.getAttribute("aria-pressed") !== "true");
});

export const logNeverExceedsFiftyEntries = always(() => logWithinLimit.current);

export const headerAlwaysReflectsLinkState = always(() => statusHeaderValid.current);

export const disabledPluginNeverFocused = always(() => noDisabledPressedButton.current);
