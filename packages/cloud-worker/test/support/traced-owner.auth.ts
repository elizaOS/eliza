// spec/cloud/shared/dispatchOnce.md, "A receipt binds its owner, kind, request digest, provider key and stale duration once"
import { type Sender, authenticated } from "../../gen/_machine.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";

export function tracedOwner(owner: SessionOwner): Sender<SessionOwner> {
  return authenticated(owner);
}
