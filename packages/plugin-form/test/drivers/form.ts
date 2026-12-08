// spec/form/index.md, "Story: Complete a form across several turns"; spec/form/index.md, "Each captured answer belongs to one field in the participant's current form"; spec/form/index.md, "Only a complete, current form can be submitted, and its result is frozen"; spec/form/index.md, "The participant can shelve and resume an unexpired form, cancel it, or let it expire"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/form.conformance.ts";
import type { FormSession } from "../../gen/form.ts";
import { FormService } from "../../src/index.vibe";

let service = new FormService();
const owners = new Map<string, string>();

const runEvent = async (key: string, input: unknown): Promise<"accepted" | "refused"> => {
  try {
    const accepted = await Effect.runPromise(service.dispatchRawEvent(key, input, owners.get(key)));
    if (!owners.has(key) && accepted.ownerId !== "") {
      owners.set(key, accepted.ownerId);
    }
    return "accepted";
  } catch {
    return "refused";
  }
};

export const driver: Driver<FormSession> = {
  reset: () => {
    service = new FormService();
    owners.clear();
  },
  dispatch: (key, event) => runEvent(key, event),
  receive: (key, raw) => runEvent(key, raw),
  observe: async (key) => {
    const ownerId = owners.get(key) ?? "unstarted";
    return await service.readSession({ ownerId, sessionId: key });
  },
};

export const options: Options<FormSession> = { keys: ["session-a", "session-b"] };
