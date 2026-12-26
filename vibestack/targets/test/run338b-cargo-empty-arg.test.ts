import { expect, test } from "vitest";
import { parseCargoRunCommand } from "../shared.ts";

test("an empty quoted argument is kept", () => {
  expect(parseCargoRunCommand('cargo run --bin app -- ""')?.binArgs).toEqual([""]);
  expect(parseCargoRunCommand("cargo run --bin app -- x")?.binArgs).toEqual(["x"]);
});
