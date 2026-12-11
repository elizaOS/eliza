// spec/assistant/todos.md, "Story: Keep my to-do list as I asked, once"
import type { Driver, Options } from "../../gen/assistant__todos.conformance.ts";
import type { Todos } from "../../gen/assistant__todos.ts";
import { todosState, todosStep } from "../../src/todos.vibe";
import { assistantStoreDriver } from "./_assistant-harness.ts";

export const driver: Driver<Todos> & AsyncDisposable = assistantStoreDriver(
  (_key, event) => todosStep(event),
  () => todosState(),
);
export const options: Options<Todos> = { keys: ["todos-a", "todos-b"] };
