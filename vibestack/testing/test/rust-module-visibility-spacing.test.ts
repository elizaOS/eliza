import { expect, test } from "vitest";
import { rustModules } from "../rust-lex.ts";

test("rustModules reads a module however its visibility is spaced", () => {
  const raw = "pub(crate)mod tight;\npub (crate) mod spaced;\npub mod plain;\nmod bare;\n";
  const names = [...rustModules("/repo/src/lib.rs", raw)].map((m) => m.name);
  expect(names).toEqual(["tight", "spaced", "plain", "bare"]);
});

test("rustModules still leaves inline modules and other items alone", () => {
  const raw = "pub(crate) mod inline {}\npub fn f() {}\n";
  expect([...rustModules("/repo/src/lib.rs", raw)]).toEqual([]);
});
