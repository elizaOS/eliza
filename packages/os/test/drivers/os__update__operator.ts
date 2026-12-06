// spec/os/update/operator.md, "Story: Update a device by cable"; spec/os/update/operator.md, "Story: Get back if the update fails"
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/os__update__operator.conformance.ts";
import type { Event, OperatorJournal } from "../../gen/os__update__operator.ts";
import { openOperatorMachine, type JournalBinding, type OperatorJournalStore } from "../../src/image/ota-journal.vibe";
import { storedMachineDriver } from "./driver-support.ts";

const DIGEST = "a".repeat(64);

function bindingFor(key: string): JournalBinding {
  return { serial: key, channel: DIGEST, installedRecord: DIGEST, candidateRecord: DIGEST, ota: DIGEST };
}

export const driver: Driver & AsyncDisposable = storedMachineDriver<Event, OperatorJournal, OperatorJournalStore>(
  "eliza-os-ota-operator-",
  "the operator journal store",
  (key, root) => openOperatorMachine(path.join(root, "journal.json"), bindingFor(key)).pipe(Effect.provide(NodeServices.layer)),
);

export const options: Options = { keys: ["device-a", "device-b"] };
