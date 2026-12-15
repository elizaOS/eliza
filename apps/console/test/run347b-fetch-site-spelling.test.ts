import { expect, test } from "vitest";
import { fetchSite } from "../src/dev/environment.vibe";

test("a fetch site reads however it is spelled", () => {
  expect(fetchSite("Same-Origin")).toBe("SameOrigin");
  expect(fetchSite(" cross-site ")).toBe("CrossSite");
  expect(fetchSite("same-site")).toBe("SameSite");
  expect(fetchSite(undefined)).toBe("NoFetchMetadata");
  expect(fetchSite(["same-origin"])).toBe("NoFetchMetadata");
  expect(fetchSite("none")).toBe("NoFetchMetadata");
  expect(fetchSite("same-origin, same-origin")).toBe("NoFetchMetadata");
});
