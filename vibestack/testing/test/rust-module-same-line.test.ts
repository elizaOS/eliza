import { expect, test } from "vitest";
import { rustModules } from "../rust-lex.ts";

test("rustModules reads every file module declared on one line", () => {
  const raw = "mod a; mod b;\npub mod c; pub(crate) mod d;\nmod e {} mod f;\n";
  const names = [...rustModules("/repo/src/lib.rs", raw)].map((m) => m.name);
  expect(names).toEqual(["a", "b", "c", "d", "f"]);
});

test("rustModules still leaves inline modules and other items alone", () => {
  const raw = "mod inline {} pub fn f() {}\n";
  expect([...rustModules("/repo/src/lib.rs", raw)]).toEqual([]);
});
