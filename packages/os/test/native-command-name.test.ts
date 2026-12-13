// spec/os/browser/chromium.md, "Story: Use the owned browser only with its expected identity"
import { expect, it } from "vitest";
import { parseCommand } from "../browser/src/native-wire.mjs";

it("a padded tab id and a blank selector are refused and a written command stands (spec/os/browser/chromium.md, 'Story: Use the owned browser only with its expected identity')", () => {
  const command = (id, selector) => ({ type: "command", id: "req-1", command: { subaction: "click", id, selector } });
  expect(parseCommand(command("1", "#save")).command.id).toBe("1");
  expect(() => parseCommand(command("001", "#save"))).toThrow();
  expect(() => parseCommand(command("1", " "))).toThrow();
  expect(() => parseCommand(command("1", 42))).toThrow();
  expect(parseCommand({ type: "command", id: "req-2", command: { subaction: "list" } }).command.subaction).toBe("list");
});
