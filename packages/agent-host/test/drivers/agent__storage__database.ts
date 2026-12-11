// spec/agent/storage/database.md, "Story: Keep the agent's records in one store that never loses a committed write"; spec/agent/storage/database.md, "Story: Forget old logs on schedule"
import type { Driver, Options } from "../../gen/agent__storage__database.conformance.ts";
import type { Store } from "../../gen/agent__storage__database.ts";
import { openStorageLifecycle } from "../../src/storage/migrate.vibe";
import { syncMachineDriver } from "../support/driver-harness.ts";

export const driver: Driver<Store> = syncMachineDriver(openStorageLifecycle);
export const options: Options<Store> = { keys: ["a", "b"] };
