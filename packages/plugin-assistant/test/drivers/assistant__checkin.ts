// spec/assistant/checkin.md, "Story: Summarize my day only from a real answer"
import type { Driver, Options } from "../../gen/assistant__checkin.conformance.ts";
import type { Checkin } from "../../gen/assistant__checkin.ts";
import { checkinSession } from "../../src/checkin.vibe";
import { assistantSessionDriver } from "./_assistant-harness.ts";

export const driver: Driver<Checkin> = assistantSessionDriver(checkinSession);
export const options: Options<Checkin> = { keys: ["checkin-a", "checkin-b"] };
