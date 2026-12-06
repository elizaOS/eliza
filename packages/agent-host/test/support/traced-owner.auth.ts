// spec/agent/deviceActions/index.md, "A device enrolls under its own key as the agent's installation"; spec/agent/tasks/index.md, "Every task request comes from the launch account of a started host"; spec/agent/tasks/store.md, "Storage opens only with a private path, the exclusive lock, a 32-byte key and the launch account"
import { type Sender, authenticated } from "../../gen/_machine.ts";
import type { Owner } from "../../gen/core__interactiveTask.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";

export function tracedOwner(owner: SessionOwner): Sender<SessionOwner> {
  return authenticated(owner);
}

export function tracedTaskOwner(owner: Owner): Sender<Owner> {
  return authenticated(owner);
}

export function tracedTaskAccount(account: string): Sender<string> {
  return authenticated(account);
}
