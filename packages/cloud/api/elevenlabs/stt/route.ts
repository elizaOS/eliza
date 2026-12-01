import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { Hono } from "hono";
import speech from "../../v1/voice/stt/route";

/** Mount the canonical speech handler in this Worker request. */
export default new Hono<AppEnv>().route("/", speech);
