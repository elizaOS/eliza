import { subscribe } from "node:diagnostics_channel";
import { writeSync } from "node:fs";

// eslint-disable-next-line no-control-regex
export function checkPhaseText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim();
}

export function checkPhaseEnv(env: Record<string, string | undefined>, name: string): string {
  const key = Object.keys(env).find((entry) => checkPhaseText(entry) === name);
  return checkPhaseText((key === undefined ? undefined : env[key]) ?? "");
}

export function checkPhaseEnabled(env: Record<string, string | undefined>): boolean {
  return checkPhaseEnv(env, "GITHUB_ACTIONS").toLowerCase() === "true" && checkPhaseEnv(env, "GITHUB_JOB").toLowerCase() === "check";
}

export function checkPhaseTiming(timing: unknown): { phase: string; event: string; elapsedMs: number } {
  const fields = new Map<string, unknown>();
  if (timing !== null && typeof timing === "object") for (const [key, value] of Object.entries(timing)) fields.set(checkPhaseText(key), value);
  const elapsed = fields.get("elapsedMs");
  return {
    phase: checkPhaseText(String(fields.get("phase") ?? "")),
    event: checkPhaseText(String(fields.get("event") ?? "")),
    elapsedMs: typeof elapsed === "string" ? Number(checkPhaseText(elapsed).replace(/_/g, "")) : Number(elapsed),
  };
}

if (checkPhaseEnabled(process.env)) {
  subscribe("vibestack:check:phase", (timing) => {
    try {
      writeSync(2, `check phase ${JSON.stringify(checkPhaseTiming(timing))}\n`);
    } catch {
      return;
    }
  });
}
