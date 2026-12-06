// spec/inbox/screen/index.md, "Story: See my mail"; spec/inbox/screen/index.md, "Story: Read further back"; spec/inbox/screen/index.md, "Story: Choose messages"; spec/inbox/screen/index.md, "Story: Connect Gmail and keep to its grant"; spec/inbox/screen/index.md, "Story: Tell Home what needs attention"
import type { Driver, Options } from "../../gen/inbox__screen.conformance.ts";
import type { Mailbox } from "../../gen/inbox__screen.ts";
import { InboxScreen } from "../../src/index.vibe";
import { createInboxScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxScreenDriver(InboxScreen, ["mailbox-a", "mailbox-b"]);
export const driver: Driver<Mailbox> = built.driver;
export const options: Options<Mailbox> = built.options;
