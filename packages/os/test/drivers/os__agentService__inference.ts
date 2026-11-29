// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"; spec/os/agentService/inference.md, "One pass runs at a time on its own context, nothing is freed under it, and a failed pass drops the context it used"
import type { Driver, Options } from "../../gen/os__agentService__inference.conformance.ts";
import { answerDriverLines, jvmDriver } from "./jvm-adapter.ts";

const KEY = "host";

export const driver: Driver & AsyncDisposable = jvmDriver("ai.eliza.os.agent.inference.InferenceHostReplay");
export const options: Options = { keys: [KEY] };

if (import.meta.main) await answerDriverLines(driver, KEY);
