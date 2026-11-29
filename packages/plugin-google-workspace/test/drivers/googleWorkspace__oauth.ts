// spec/googleWorkspace/oauth.md, "Story: Connect, refresh, and disconnect a Google Workspace account without leaving stale grants active"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/googleWorkspace__oauth.conformance.ts";
import type { WorkspaceConnection } from "../../gen/googleWorkspace__oauth.ts";
import { GoogleWorkspaceService } from "../../src/index.vibe";

let service = new GoogleWorkspaceService();

async function runTransition(work: Effect.Effect<WorkspaceConnection, unknown>): Promise<"accepted" | "refused"> {
  const result = await Effect.runPromise(Effect.result(work));
  return result._tag === "Success" ? "accepted" : "refused";
}

export const driver: Driver<WorkspaceConnection> = {
  reset() {
    service = new GoogleWorkspaceService();
  },
  async dispatch(key, event) {
    switch (event.type) {
      case "startOAuth":
        return runTransition(service.startAccountOAuth(key, event.stateNonce));
      case "completeOAuth":
        return runTransition(service.completeAccountOAuth(key, event.stateNonce, event.hasRefresh, event.scopes));
      case "cancelOAuth":
        return runTransition(service.cancelAccountOAuth(key));
      case "expireAccess":
        return runTransition(service.expireAccountAccess(key));
      case "refreshAccess":
        return runTransition(service.refreshAccountAccess(key, event.succeeded));
      case "disconnect":
        return runTransition(service.disconnectAccount(key));
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  },
  observe: (key) => Effect.runPromise(service.accountOAuthState(key)),
};

export const options: Options<WorkspaceConnection> = { keys: ["work", "personal"] };
