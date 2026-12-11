// spec/inbox/screen/suggestion.md, "Story: Review what is offered into my email"
import type { Driver, Options } from "../../gen/inbox__screen__suggestion.conformance.ts";
import type { Offer } from "../../gen/inbox__screen__suggestion.ts";
import { InboxSuggestion } from "../../src/index.vibe";
import { createInboxSenderScreenDriver } from "./_inbox-screen-harness.ts";

const built = createInboxSenderScreenDriver(InboxSuggestion, ["suggestion-a", "suggestion-b"]);
export const driver: Driver<Offer> = built.driver;
export const options: Options<Offer> = built.options;
