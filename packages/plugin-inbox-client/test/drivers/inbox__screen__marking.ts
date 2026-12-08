// spec/inbox/screen/marking.md, "Story: Mark mail read or unread"
import type { Driver, Options } from "../../gen/inbox__screen__marking.conformance.ts";
import type { Marking } from "../../gen/inbox__screen__marking.ts";
import { InboxMarking } from "../../src/index.vibe";
import { createInboxSenderScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxSenderScreenDriver(InboxMarking, ["marking-a", "marking-b"]);
export const driver: Driver<Marking> = built.driver;
export const options: Options<Marking> = built.options;
