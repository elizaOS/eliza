import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { boatPlan, boatTypesToTry, parseBoatLimits } from "../boat.ts";

/** `boat limits --json` on the $20/month plan, trimmed to the fields the parser reads and their neighbours. */
const limits = {
  accessTier: "standard", accountPlan: "user", activeSandboxPlanKey: "box_20", activeSandboxes: 1, canStart: true,
  creditBalanceHours: 553.27, creditBalanceSeconds: 1991784,
  currentLimits: { activeSandboxes: 100, creationRatePerMinute: 12, creationRequestsPerDay: 200, creationRequestsPerHour: 60 },
  machineTypes: [
    { available: true, reason: null, type: "small" },
    { available: true, reason: null, type: "default" },
    { available: true, reason: null, type: "large" },
    { available: false, reason: "needs the $100/month plan or higher", type: "xlarge" },
  ],
  maxActiveSandboxes: 100, plan: null, planIncluded: { periodEnd: "2027-01-01T18:20:58.000Z", vmHours: 555.56, vmHoursRemaining: 553.27 },
  planName: null, sandboxPlanKey: "box_20", trialLimits: { activeSandboxes: 2 },
};

describe("boat plan", () => {
  it("reads the plan, its machine types and its limits from boat limits --json", () => {
    expect(parseBoatLimits(limits)).toEqual({ plan: "box_20", available: ["small", "default", "large"], remainingHours: 553.27, activeSandboxes: 1, maxActiveSandboxes: 100 });
    expect(parseBoatLimits(JSON.parse(JSON.stringify({ ...limits, maxActiveSandboxes: undefined, creditBalanceHours: undefined })))).toMatchObject({ remainingHours: 553.27, maxActiveSandboxes: 100 });
  });

  it("answers the plan boat gave even when its cache cannot be written", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boat-plan-"));
    const beforePath = process.env.PATH;
    const beforeCache = process.env.XDG_CACHE_HOME;
    try {
      fs.writeFileSync(path.join(dir, "limits.json"), JSON.stringify(limits));
      fs.writeFileSync(path.join(dir, "boat"), `#!/bin/sh\nexec cat "${path.join(dir, "limits.json")}"\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "cache"), "");
      process.env.PATH = `${dir}:${beforePath ?? ""}`;
      process.env.XDG_CACHE_HOME = path.join(dir, "cache");
      await expect(boatPlan()).resolves.toMatchObject({ plan: "box_20", available: ["small", "default", "large"] });
    } finally {
      if (beforePath === undefined) delete process.env.PATH; else process.env.PATH = beforePath;
      if (beforeCache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = beforeCache;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("assumes every type when boat cannot say", () => {
    expect(parseBoatLimits(undefined)).toEqual({ plan: null, available: ["small", "default", "large", "xlarge"], remainingHours: null, activeSandboxes: null, maxActiveSandboxes: null });
  });

  it("steps down from the preferred type, capped by the plan, to default", () => {
    const all = ["small", "default", "large", "xlarge"] as const;
    expect(boatTypesToTry("xlarge", all)).toEqual(["xlarge", "large", "default"]);
    expect(boatTypesToTry("xlarge", ["small", "default", "large"])).toEqual(["large", "default"]);
    expect(boatTypesToTry("large", ["small", "default"])).toEqual(["default"]);
    expect(boatTypesToTry("default", all)).toEqual(["default"]);
    expect(boatTypesToTry("small", all)).toEqual(["small"]);
    expect(boatTypesToTry("large", ["small"])).toEqual(["small"]);
    expect(boatTypesToTry("xlarge", ["default", "xlarge"])).toEqual(["xlarge", "default"]);
    expect(boatTypesToTry("large", [])).toEqual(["large", "default"]);
  });
});
