// spec/inbox/screen/sending.md, "Story: Send a draft I reviewed"; spec/inbox/screen/sending.md, "Story: Save my draft to Gmail, or delete it there, knowingly"; spec/inbox/screen/sending.md, "Story: Archive or trash mail, with Undo"; spec/inbox/screen/sending.md, "Story: Restore mail I archived or trashed"; spec/inbox/screen/sending.md, "Story: Change the stars or read state of selected mail"; spec/inbox/screen/sending.md, "Story: Start over"
import type { Driver, Options } from "../../gen/inbox__screen__sending.conformance.ts";
import type { Operations } from "../../gen/inbox__screen__sending.ts";
import { InboxOperations } from "../../src/index.vibe";
import { createInboxSenderScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxSenderScreenDriver(InboxOperations, ["sending-a", "sending-b"]);
export const driver: Driver<Operations> = built.driver;
export const options: Options<Operations> = built.options;
