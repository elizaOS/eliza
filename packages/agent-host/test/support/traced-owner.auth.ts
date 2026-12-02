// spec/agent/deviceActions/index.md, "A device enrolls under its own key as the agent's installation"
import { type Sender, authenticated } from "../../gen/_machine.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";

/**
 * The owner a conformance trace sends an event as. The check plays the device and the agent's owner, and the model
 * chooses who that is, so the owner it names stands for the one the agent would have established.
 */
export function tracedOwner(owner: SessionOwner): Sender<SessionOwner> {
  return authenticated(owner);
}
