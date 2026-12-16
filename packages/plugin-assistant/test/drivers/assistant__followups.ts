// spec/assistant/followups.md, "Story: Remind me about approvals I left open, and stop once I answered"
import type { Driver, Options } from "../../gen/assistant__followups.conformance.ts";
import type { Followups } from "../../gen/assistant__followups.ts";
import { followupsSession } from "../../src/followups.vibe";
import { assistantSessionDriver } from "./_assistant-harness.ts";

export const driver: Driver<Followups> = assistantSessionDriver(followupsSession);
export const options: Options<Followups> = { keys: ["followup-a", "followup-b"] };
