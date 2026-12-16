import { expect, test } from "vitest";
import { emptyStateTitle } from "../src/Console.tsx";

test("a filtered log does not read as an empty log", () => {
  expect(emptyStateTitle(0)).toBe("No changes yet");
  expect(emptyStateTitle(3)).toBe("No matching changes");
});
