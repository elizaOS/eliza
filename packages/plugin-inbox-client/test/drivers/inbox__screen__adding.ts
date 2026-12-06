// spec/inbox/screen/adding.md, "Story: Add files and people to my draft"
import type { Driver, Options } from "../../gen/inbox__screen__adding.conformance.ts";
import type { Adding } from "../../gen/inbox__screen__adding.ts";
import { InboxAdding } from "../../src/index.vibe";
import { createInboxScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxScreenDriver(InboxAdding, ["adding-a", "adding-b"]);
export const driver: Driver<Adding> = built.driver;
export const options: Options<Adding> = built.options;
