// spec/agent/deviceActions/index.md, "A device enrolls under its own key as the agent's installation"
import { type Sender, authenticated } from "../../gen/_machine.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";

export function tracedOwner(owner: SessionOwner): Sender<SessionOwner> {
  return authenticated(owner);
}
