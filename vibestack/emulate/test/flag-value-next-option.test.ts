import { expect, test } from "vitest";
import { runEmulateCommand } from "../cli.ts";

test("a value flag does not swallow the next option as its value", async () => {
  let output = "";
  let fetched = false;
  const code = await runEmulateCommand(
    ["capture", "--service", "--json", "--url", "https://example.test"],
    "/tmp",
    {
      stdout: (chunk) => { output += chunk; },
      stderr: (chunk) => { output += chunk; },
      fetchImpl: (async () => { fetched = true; throw new Error("must not fetch"); }) as typeof fetch,
    },
  );
  expect(code).toBe(2);
  expect(output).toContain("--service requires a value");
  expect(fetched).toBe(false);
});
