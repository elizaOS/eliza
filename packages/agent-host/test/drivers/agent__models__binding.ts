// spec/agent/models/binding.md, "The binding is set once from an admitted launch and never changes while the process runs"; spec/agent/models/binding.md, "A pushed credential replaces the key only at a higher version of the launch account, and needs no restart"
import { Cause, Effect, Exit, Redacted } from "effect";
import type { Driver, Options } from "../../gen/agent__models__binding.conformance.ts";
import type { Event, ModelBinding } from "../../gen/agent__models__binding.ts";
import { openModelBinding } from "../../src/models/binding.vibe";

type Binding = Effect.Success<ReturnType<typeof openModelBinding>>;

const held = new Map<string, Binding>();

const heldFor = (key: string): Binding => {
  const found = held.get(key);
  if (found !== undefined) return found;
  const made = Effect.runSync(openModelBinding());
  held.set(key, made);
  return made;
};

function isRejected(error: unknown): boolean {
  return typeof error === "object" && error !== null && "_tag" in error && (error._tag === "Rejected" || error._tag === "BindRefused");
}

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const binding = heldFor(key);
  switch (event.type) {
    case "bind": {
      const initialKey = event.view.credentialVersion > 0
        ? { version: event.view.credentialVersion, value: Redacted.make("sk-initial-key-12345") }
        : undefined;
      const outcome = Effect.runSyncExit(binding.bind(event.doc, event.view, event.cerebrasRoute, initialKey));
      if (Exit.isSuccess(outcome)) return "accepted";
      if (isRejected(Cause.squash(outcome.cause))) return "refused";
      throw Cause.squash(outcome.cause);
    }
    case "startCall": {
      const outcome = Effect.runSyncExit(binding.startCall(event.handler, event.now));
      if (Exit.isSuccess(outcome)) return typeof outcome.value === "number" ? "accepted" : "refused";
      if (isRejected(Cause.squash(outcome.cause))) return "refused";
      throw Cause.squash(outcome.cause);
    }
    case "answerCall": {
      const outcome = Effect.runSyncExit(binding.answerCall(event.id, event.now));
      if (Exit.isSuccess(outcome)) return "accepted";
      if (isRejected(Cause.squash(outcome.cause))) return "refused";
      throw Cause.squash(outcome.cause);
    }
    case "refuseCall": {
      const outcome = Effect.runSyncExit(binding.refuseCall(event.id, event.now, event.e));
      if (Exit.isSuccess(outcome)) return "accepted";
      if (isRejected(Cause.squash(outcome.cause))) return "refused";
      throw Cause.squash(outcome.cause);
    }
    case "pushCredential": {
      const route = binding.routes.find((candidate) => candidate.path === "/api/host/cloud-credential");
      if (route === undefined) throw new Error("Missing cloud-credential route");
      const account = event.account.tag === "SignedIn"
        ? { userId: event.account.userId, organizationId: event.account.organizationId }
        : { userId: "", organizationId: "" };
      const answer = await route.handler({
        parameters: new Map(),
        query: new Map(),
        headers: new Map(),
        body: { version: event.version, credential: "sk-pushed-cloud-key-12345", expiresAt: 1_000_000, account },
        signal: new AbortController().signal,
      });
      if (answer instanceof Response) throw new Error("Unexpected streaming credential reply");
      return answer.status === 200 ? "accepted" : "refused";
    }
  }
}

export const driver: Driver<ModelBinding> = {
  reset: () => { held.clear(); },
  dispatch: (key, event) => send(key, event),
  observe: (key) => Effect.runSync(heldFor(key).state()),
};

export const options: Options<ModelBinding> = { keys: ["a", "b"] };
