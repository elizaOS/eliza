// spec/agent/voice/session.md, "Story: Send my words once I finish speaking"; spec/agent/voice/session.md, "Story: Report what of an interrupted reply I heard"; spec/agent/voice/session.md, "Story: Show which phase the voice session is in"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/agent__voice__session.conformance.ts";
import type { VoiceSession } from "../../gen/agent__voice__session.ts";
import { advanceVoiceMachine, openVoiceMachine, type VoiceMachine } from "../../src/voice/session.vibe";

const held = new Map<string, VoiceMachine>();

const heldFor = (key: string): VoiceMachine => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = openVoiceMachine();
  held.set(key, made);
  return made;
};

export const driver: Driver<VoiceSession> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => advanceVoiceMachine(heldFor(key), event) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(heldFor(key).get()),
};

export const options: Options<VoiceSession> = { keys: ["a", "b"] };
