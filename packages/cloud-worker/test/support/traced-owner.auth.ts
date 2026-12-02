// spec/cloud/shared/dispatchOnce.md, "A receipt binds its owner, kind, request digest, provider key and stale duration once"
import { type Sender, authenticated } from "../../gen/_machine.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";

/**
 * The owner a conformance trace sends an event as. The check plays the signed-in caller and the model chooses who
 * that is, so the owner it names stands for the one `authenticate` would have admitted.
 */
export function tracedOwner(owner: SessionOwner): Sender<SessionOwner> {
  return authenticated(owner);
}
