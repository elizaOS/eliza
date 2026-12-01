import { createHash } from "node:crypto";
import { getCloudAwareEnv } from "../runtime/cloud-bindings";
import { buildRedisClient, isCloudflareWorkerRuntime } from "./redis-factory";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export function inferenceStorePrefix(): string {
  return "inference:readonly:v1:" + hash(getCloudAwareEnv().ENVIRONMENT ?? "local") + ":";
}
type InferenceStore = NonNullable<ReturnType<typeof buildRedisClient>> & {
  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
  evalRo(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
};
let lastStore: { id: string; client: InferenceStore } | undefined;
export function inferenceStoreClient(): InferenceStore {
  const bindings = getCloudAwareEnv();
  const url = bindings.ELIZA_V3_INFERENCE_REDIS_URL;
  const token = bindings.ELIZA_V3_INFERENCE_REDIS_TOKEN;
  if ((url !== undefined || token !== undefined) && (!url?.trim() || !token?.trim()))
    throw new Error("Dedicated inference Redis requires its stage URL and bearer.");
  const env: NodeJS.ProcessEnv =
    url && token
      ? {
          DIRECT_REDIS_BACKEND: "redis-rest",
          KV_REST_API_URL: url,
          KV_REST_API_TOKEN: token,
        }
      : bindings;
  const id = hash(
    JSON.stringify([
      env.DIRECT_REDIS_BACKEND,
      env.REDIS_URL,
      env.KV_REST_API_URL,
      env.KV_REST_API_TOKEN,
      env.UPSTASH_REDIS_REST_URL,
      env.UPSTASH_REDIS_REST_TOKEN,
    ]),
  );
  const reusable = env.DIRECT_REDIS_BACKEND === "redis-rest" || !isCloudflareWorkerRuntime();
  if (reusable && lastStore?.id === id) return lastStore.client;
  const store = buildRedisClient(env);
  if (!store || typeof store.evalRo !== "function" || typeof store.eval !== "function")
    throw new Error("Read-only inference Redis is unavailable");
  const client = store as InferenceStore;
  if (reusable) lastStore = { id, client };
  return client;
}
