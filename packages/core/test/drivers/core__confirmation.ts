// spec/core/confirmation.md, "Story: Settle an explicit confirmation from the user's reply"; spec/core/confirmation.md, "A refusal overrides an initial affirmative and an unclear reply stays pending"
import type { Driver } from "../../gen/core__confirmation.conformance.ts";
import type { Confirmation } from "../../gen/core__confirmation.ts";
import { requireConfirmationPromise } from "../../src/utils/confirmation.vibe";
import type { Memory } from "../../src/types/memory.vibe";
import type { UUID } from "../../src/types/primitives.vibe";
import type { IAgentRuntime } from "../../src/types/runtime.vibe";

interface Entry {
  readonly cache: Map<string, unknown>;
  readonly runtime: IAgentRuntime;
  status: Confirmation["status"];
  refusal: boolean;
  affirmative: boolean;
  seq: number;
}

const entries = new Map<string, Entry>();
const roomId: UUID = "00000000-0000-4000-8000-000000000001";
const entityId: UUID = "00000000-0000-4000-8000-000000000002";

function makeMessage(seq: number, text: string): Memory {
  return {
    id: `00000000-0000-4000-8000-${String(seq + 10).padStart(12, "0")}`,
    entityId,
    roomId,
    content: { text },
  };
}

function makeRuntime(cache: Map<string, unknown>): IAgentRuntime {
  const host = {
    getCache: <T>(key: string) => Promise.resolve(cache.get(key) as T | undefined),
    setCache: <T>(key: string, value: T) => {
      cache.set(key, value);
      return Promise.resolve(true);
    },
    deleteCache: (key: string) => Promise.resolve(cache.delete(key)),
  };
  return host as IAgentRuntime;
}

async function entryOf(key: string): Promise<Entry> {
  const existing = entries.get(key);
  if (existing !== undefined) return existing;
  const cache = new Map<string, unknown>();
  const runtime = makeRuntime(cache);
  await requireConfirmationPromise({
    runtime,
    message: makeMessage(0, "delete my records"),
    actionName: "DELETE_RECORDS",
    pendingKey: key,
    prompt: "Confirm?",
  });
  const created: Entry = { cache, runtime, status: "Waiting", refusal: false, affirmative: false, seq: 0 };
  entries.set(key, created);
  return created;
}

function replyText(refusal: boolean, affirmative: boolean): string {
  if (refusal && affirmative) return "yes, actually no cancel";
  if (refusal) return "no, cancel";
  if (affirmative) return "yes, confirm";
  return "maybe?";
}

export const driver: Driver<Confirmation> = {
  reset() {
    entries.clear();
  },
  async dispatch(key, event) {
    const entry = await entryOf(key);
    if (entry.status !== "Waiting") return "refused";
    entry.seq += 1;
    const decision = await requireConfirmationPromise({
      runtime: entry.runtime,
      message: makeMessage(entry.seq, replyText(event.refusal, event.affirmative)),
      actionName: "DELETE_RECORDS",
      pendingKey: key,
      prompt: "Confirm?",
    });
    if (decision.status === "pending") return "refused";
    entry.status = decision.status === "confirmed" ? "Confirmed" : "Declined";
    entry.refusal = event.refusal;
    entry.affirmative = event.affirmative;
    return "accepted";
  },
  async observe(key) {
    const entry = await entryOf(key);
    return { status: entry.status, refusal: entry.refusal, affirmative: entry.affirmative };
  },
};
