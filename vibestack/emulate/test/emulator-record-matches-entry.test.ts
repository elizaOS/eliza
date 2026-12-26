import { describe, expect, it } from "vitest";
import { emulatorRecordMatchesEntry } from "../runtime.ts";

const record = { startCommand: "serve --port 1111", baseUrlEnv: "SVC_URL", port: 1111 };

describe("emulatorRecordMatchesEntry", () => {
  it("reuses a tracked process only while the manifest entry is unchanged", () => {
    expect(emulatorRecordMatchesEntry(record, { ...record })).toBe(true);
  });

  it("rejects reuse after the command, port, or base-url env changes", () => {
    expect(emulatorRecordMatchesEntry(record, { ...record, startCommand: "serve --port 2222" })).toBe(false);
    expect(emulatorRecordMatchesEntry(record, { ...record, port: 2222 })).toBe(false);
    expect(emulatorRecordMatchesEntry(record, { ...record, baseUrlEnv: "OTHER_URL" })).toBe(false);
    expect(emulatorRecordMatchesEntry(record, { startCommand: record.startCommand, baseUrlEnv: record.baseUrlEnv })).toBe(false);
  });
});
