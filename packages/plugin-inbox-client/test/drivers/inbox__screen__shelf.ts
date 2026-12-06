// spec/inbox/screen/shelf.md, "Story: Keep drafts set aside"
import type { Driver, Options } from "../../gen/inbox__screen__shelf.conformance.ts";
import type { Shelf } from "../../gen/inbox__screen__shelf.ts";
import { InboxShelf } from "../../src/index.vibe";
import { createInboxPlainScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxPlainScreenDriver(InboxShelf, ["shelf-a", "shelf-b"]);
export const driver: Driver<Shelf> = built.driver;
export const options: Options<Shelf> = built.options;
