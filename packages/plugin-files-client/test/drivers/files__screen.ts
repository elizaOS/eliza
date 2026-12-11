// spec/files/screen/index.md, "Story: Browse my storage"; spec/files/screen/index.md, "Story: Arrange and filter what I see"; spec/files/screen/index.md, "Story: Change my files"; spec/files/screen/index.md, "Story: Come back after a restart"
import type { Driver, Options } from "../../gen/files__screen.conformance.ts";
import type { Files } from "../../gen/files__screen.ts";
import { FilesBrowsing } from "../../src/screen/machines.vibe";
import * as From from "../../src/screen/senders.auth.vibe";
import { createStoredSenderScreenDriver, defaultKeys } from "./_files-harness.ts";

function senderOf(by: unknown) {
  if (by === "Owner") return From.owner;
  if (by === "Agent") return From.agent;
  if (by === "Phone") return From.phone;
  return undefined;
}

export const driver: Driver<Files> = createStoredSenderScreenDriver("files/screen", FilesBrowsing, senderOf);
export const options: Options<Files> = { keys: [...defaultKeys] };
