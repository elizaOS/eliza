// spec/os/agentService/health.md, "Story: Wait longer after each restart"
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { stableRunMs } from "../gen/os__agentService__health.ts";
import { compileAdapter } from "./drivers/jvm-adapter.ts";
import { javaTool } from "./support/law-cases.ts";

it('Wait longer after each restart: an embedded runtime survives any number of exits that each follow a stable run, and a loop of early exits still stops at the allowed restarts (spec/os/agentService/health.md, "A host that allows only so many restarts counts only the exits since the last stable run")', () => {
  const main = "ai.eliza.plugins.agent.runtime.RestartBudgetJourney";
  const answer: unknown = JSON.parse(execFileSync(javaTool("java"), ["-cp", compileAdapter(main), main], { encoding: "utf8", timeout: 120_000 }));
  expect(answer).toEqual({ stableRunMs, spaced: 6, looping: 2 });
}, 180_000);
