// spec/inbox/screen/drafts.md, "Story: Write a message"; spec/inbox/screen/drafts.md, "Story: Hand a draft to an operation and hear how it ended"; spec/inbox/screen/drafts.md, "Story: Find out whether a send went"; spec/inbox/screen/drafts.md, "Story: Save my draft to Gmail and recover from a clash"; spec/inbox/screen/drafts.md, "Story: Edit a draft saved in Gmail"; spec/inbox/screen/drafts.md, "Story: Set a draft aside or discard it"; spec/inbox/screen/drafts.md, "Story: Keep the drafts the earlier version kept"
import type { Driver, Options } from "../../gen/inbox__screen__drafts.conformance.ts";
import type { Composer } from "../../gen/inbox__screen__drafts.ts";
import { InboxDrafts } from "../../src/index.vibe";
import { createInboxSenderScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxSenderScreenDriver(InboxDrafts, ["drafts-a", "drafts-b"]);
export const driver: Driver<Composer> = built.driver;
export const options: Options<Composer> = built.options;
