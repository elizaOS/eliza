// spec/os/browser/surface/profiles.md, "Story: Keep two sites' storage apart unless I share a profile"; spec/os/browser/surface/profiles.md, "Story: Sign the device out of websites"
import type { Driver, Options } from "../../gen/os__browser__surface__profiles.conformance.ts";
import type { Event, ProfilePurge } from "../../gen/os__browser__surface__profiles.ts";
import { runDriverStdin } from "./driver-support.ts";
import { jvmDriver } from "./jvm-adapter.ts";

const KEY = "profiles";

export type HeldByJava = Pick<ProfilePurge, "profiles" | "surfaces" | "clearing" | "answer">;

const view = ({ profiles, surfaces, clearing, answer }: ProfilePurge): HeldByJava => ({ profiles, surfaces, clearing, answer });

const replay = jvmDriver<Event, ProfilePurge>("ai.eliza.plugins.browsersurface.ProfilePurgeReplay");

export const driver: Driver<HeldByJava> & AsyncDisposable = { ...replay, observe: async (key) => view(await replay.observe(key)) };
export const options: Options<HeldByJava> = { keys: [KEY], view };

if (import.meta.main) await runDriverStdin(replay, KEY);
