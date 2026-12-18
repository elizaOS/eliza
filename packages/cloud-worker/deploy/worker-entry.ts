// spec/cloud/deployment.md, "Story: Serve the deployment from a Worker"
import { cachedCloudWorker, requirePublicInferenceCapacity, type CloudBindings, type WorkerExecution } from "../src/worker.vibe"

// eslint-disable-next-line no-control-regex
export function workerEntryText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function workerEntrySource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const workerEntryValueIdFields = new Set(["kind", "type", "status", "source"])
const workerEntryValueSourceFields = new Set([])
export function workerEntryValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (workerEntryValueIdFields.has(field)) return workerEntryText(value)
    if (workerEntryValueSourceFields.has(field)) return workerEntrySource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(workerEntryValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = workerEntryText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (workerEntryValueIdFields.has(field) || workerEntryValueSourceFields.has(field)) ? field : clean
      const cleaned = workerEntryValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function workerEntryName(value: unknown): string {
  return typeof value === "string" ? workerEntryText(value) : ""
}

declare const __BUNDLED_CLOUD_PROFILE__: string | undefined

const bundledProfile = typeof __BUNDLED_CLOUD_PROFILE__ === "string" && __BUNDLED_CLOUD_PROFILE__.length > 0
  ? __BUNDLED_CLOUD_PROFILE__
  : undefined

const worker = cachedCloudWorker()
const cachedBindings = new WeakMap<object, CloudBindings>()

function withBundledProfile(rawEnv: CloudBindings): CloudBindings {
  const env = workerEntryValue(rawEnv) as CloudBindings
  if (bundledProfile === undefined) {
    requirePublicInferenceCapacity(env)
    return env
  }
  const existing = cachedBindings.get(env)
  if (existing !== undefined) return existing
  const merged: CloudBindings = { ...env, CLOUD_PROFILE: bundledProfile }
  requirePublicInferenceCapacity(merged)
  cachedBindings.set(env, merged)
  return merged
}

export class RetiredDurableObject {
  fetch(): Promise<Response> {
    return Promise.resolve(new Response(null, { status: 410 }))
  }

  alarm(): Promise<void> {
    return Promise.resolve()
  }
}

export {
  RetiredDurableObject as A2ATaskState,
  RetiredDurableObject as AnonymousChatGate,
  RetiredDurableObject as AuthenticationState,
  RetiredDurableObject as DoorDashCheckoutGate,
  RetiredDurableObject as HfEgressState,
  RetiredDurableObject as InferenceRateLimitV2RollbackFloor,
  RetiredDurableObject as OnboardingSessionCoordinator,
  RetiredDurableObject as PersonalDeliveryProjection,
  RetiredDurableObject as PersonalTelegramDelivery,
  RetiredDurableObject as RateLimitState,
  RetiredDurableObject as SharedRuntimeConversation,
  RetiredDurableObject as SpeechRelayCoordinator,
  RetiredDurableObject as TwitterOAuthRefreshCoordinator,
  RetiredDurableObject as VoiceUsageState,
}

export default {
  fetch(request: Request, env: CloudBindings, execution?: WorkerExecution): Promise<Response> {
    return (workerEntryValue(worker) as typeof worker).fetch(request, withBundledProfile(env), execution)
  },
  scheduled(event: { readonly scheduledTime: number }, env: CloudBindings): Promise<void> {
    return (workerEntryValue(worker) as typeof worker).scheduled(event, withBundledProfile(env))
  },
}
