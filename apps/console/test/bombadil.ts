// spec/console/index.md, "Opening or reconnecting a tab shows the server's current link and recent reports"; spec/console/index.md, "The log keeps the newest 50 reports"; spec/console/index.md, "The launch token leaves the console server only in the launch frame and the proxied bearer"
import { always, eventually } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const booting = extract(({ document }) => document.getElementById("root")?.childElementCount === 0);
const filterReady = extract(({ document }) => {
  const filter = document.querySelector<HTMLInputElement>('main input[aria-label="Filter"]');
  return filter !== null && filter.matches(":enabled") && !filter.readOnly
    && filter.checkVisibility({ opacityProperty: true, visibilityProperty: true });
});

export const waitForFirstRender = actions(() => booting.current ? ["Wait"] : []);
export const consoleBecomesInteractive = always(eventually(() => filterReady.current).within(10, "seconds"));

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
