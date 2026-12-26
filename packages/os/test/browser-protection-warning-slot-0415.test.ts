import { expect, it } from "vitest";
import { renderWarningPage } from "../browser/protection/build.mjs";

it("fills warning page slots spelled with spaces", () => {
  expect(
    renderWarningPage("<h1>{{ heading }}</h1><p>{{\n  stopped\t}}</p>", {
      heading: "<Stop>",
      stopped: "Wait & see",
    }),
  ).toBe("<h1>&lt;Stop&gt;</h1><p>Wait &amp; see</p>");
  expect(renderWarningPage("<h1>{{heading}}</h1>", { heading: "Stop" })).toBe("<h1>Stop</h1>");
  expect(() => renderWarningPage("<h1>{{ missing }}</h1>", { heading: "Stop" })).toThrow(
    "Unknown warning page slot: missing",
  );
  expect(renderWarningPage("<h1>Stop</h1>", { heading: "Stop" })).toBe("<h1>Stop</h1>");
});
