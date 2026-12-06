// Preloaded through NODE_OPTIONS into the first process of each task of a turbo run where memory is limited (tasks.ts).
// Turbo starts each task with Node (pnpm), so that process waits here until memory admits the task, and holds its lease
// for the whole task. Turbo passes its tasks only the variables it is told to, so where leases and learned peaks are
// kept comes in this module's own address, and the processes the task starts inherit it without this module.
import { lease, MEMORY_DIR, taskKeyHere, withoutPreload } from "./memory.ts";

const dir = new URL(import.meta.url).searchParams.get("dir");
if (dir) process.env[MEMORY_DIR] = dir;
const options = withoutPreload(process.env.NODE_OPTIONS, import.meta.url);
if (options === undefined) delete process.env.NODE_OPTIONS;
else process.env.NODE_OPTIONS = options;

if (process.env.TURBO_HASH && !process.env.VIBESTACK_TASK) {
  process.env.VIBESTACK_TASK = "1";
  try {
    const held = await lease(taskKeyHere(process.cwd(), process.argv));
    held.track(process.pid);
    process.once("exit", () => held.release());
  } catch { /* a task memory could not admit still runs */ }
}
