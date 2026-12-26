import { expect, test } from "vitest";
import { resolveStage } from "../../alchemy.ts";

test("resolveStage falls through an empty or unusable USER to USERNAME", () => {
  expect(resolveStage({ env: { USER: "", USERNAME: "Alice" }, cwd: "/" }).stage).toBe("dev_alice_repo");
  expect(resolveStage({ env: { USER: "!!!", USERNAME: "Alice" }, cwd: "/" }).stage).toBe("dev_alice_repo");
});

test("resolveStage still prefers a usable USER over USERNAME", () => {
  expect(resolveStage({ env: { USER: "Bob", USERNAME: "Alice" }, cwd: "/" }).stage).toBe("dev_bob_repo");
});
