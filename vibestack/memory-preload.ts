// Preloaded through NODE_OPTIONS into the processes of a turbo run where memory is limited (tasks.ts). Turbo starts
// each task with Node (pnpm), so the task's first process waits here until memory admits the task, holds its lease
// for the whole task, and its children, which inherit VIBESTACK_TASK, take none of their own.
import { lease, taskKey, withoutPreload } from "./memory.ts";

const options = withoutPreload(process.env.NODE_OPTIONS, import.meta.url);
if (options === undefined) delete process.env.NODE_OPTIONS;
else process.env.NODE_OPTIONS = options;

if (process.env.TURBO_HASH && !process.env.VIBESTACK_TASK) {
  process.env.VIBESTACK_TASK = "1";
  try {
    const held = await lease(taskKey(process.cwd(), process.argv));
    held.track(process.pid);
    process.once("exit", () => held.release());
  } catch { /* a task memory could not admit still runs */ }
}
