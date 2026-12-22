import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listEmulatorProcesses } from "../runtime.ts";

function rootWithRecord(record: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vs-emu-record-"));
  const dir = path.join(root, ".spec-cache", "emulate", "pids");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "svc.json"), JSON.stringify(record));
  return root;
}

const base = {
  service: "svc",
  pid: process.pid,
  startCommand: "node server.js",
  baseUrlEnv: "SVC_URL",
  logFile: ".spec-cache/emulate/logs/svc.log",
  startedAt: "2026-12-22T00:00:00.000Z",
};

describe("emulator PID record validation", () => {
  it("ignores a record whose port cannot be probed instead of throwing", async () => {
    const result = await listEmulatorProcesses(rootWithRecord({ ...base, port: 99_999 }));
    expect(result.running).toEqual([]);
  });

  it("ignores a record with a fractional pid", async () => {
    const result = await listEmulatorProcesses(rootWithRecord({ ...base, pid: 1.5 }));
    expect(result.running).toEqual([]);
  });

  it("still lists a valid record", async () => {
    const result = await listEmulatorProcesses(rootWithRecord(base));
    expect(result.running.map((entry) => entry.service)).toEqual(["svc"]);
  });
});
