// spec/inbox/screen/message.md, "Story: Read a message"; spec/inbox/screen/message.md, "Story: Read a saved message offline"; spec/inbox/screen/message.md, "Story: Stay safe with what a message carries"; spec/inbox/screen/message.md, "Story: Ask the agent about a message"
import type { Driver, Options } from "../../gen/inbox__screen__message.conformance.ts";
import type { MessageView } from "../../gen/inbox__screen__message.ts";
import { InboxMessage } from "../../src/index.vibe";
import { createInboxScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxScreenDriver(InboxMessage, ["message-a", "message-b"]);
export const driver: Driver<MessageView> = built.driver;
export const options: Options<MessageView> = built.options;
