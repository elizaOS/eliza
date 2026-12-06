// spec/blocker/index.md, "Story: Block distractions for a chosen interval"; spec/blocker/index.md, "Observations and expiry callbacks only affect the matching generation"
import { Clock, Effect, Layer } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import type { Driver, Options } from "../../gen/blocker.conformance.ts"
import type { Event, FocusBlock } from "../../gen/blocker.ts"
import { clearFocus, enableFocus, FocusBackend } from "../../src/index.vibe"
import * as From from "../../src/senders.auth.vibe"

interface Deferred<A> {
  readonly promise: Promise<A>
  readonly resolve: (value: A) => void
}

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "beforeApply"; readonly generation: number; readonly release: (applied: boolean) => void; readonly done: Promise<void> }
  | { readonly kind: "beforeClear"; readonly generation: number; readonly release: (cleared: boolean) => void; readonly done: Promise<void> }

interface Control {
  now: number
  slotRaw: string | undefined
  gate: Gate
  cancelling: boolean
  onBeforeApply: (() => void) | undefined
  onBeforeClear: (() => void) | undefined
  activeDone: Promise<void>
}

interface Entity {
  readonly control: Control
  readonly clock: Clock.Clock
  readonly store: KeyValueStore.KeyValueStore
  readonly backend: FocusBackend["Service"]
}

const INITIAL_BLOCK: FocusBlock = {
  phase: "BlockIdle",
  ownerId: "",
  blockKind: "WebsiteBlock",
  targets: [],
  generation: 0,
  expiry: 0,
}

const entities = new Map<string, Entity>()

const deferred = <A>(): Deferred<A> => Promise.withResolvers<A>()

function freshControl(): Control {
  return {
    now: 0,
    slotRaw: undefined,
    gate: { kind: "idle" },
    cancelling: false,
    onBeforeApply: undefined,
    onBeforeClear: undefined,
    activeDone: Promise.resolve(),
  }
}

function makeClock(control: Control): Clock.Clock {
  const nanos = () => BigInt(control.now) * 1_000_000n
  return {
    sleep: () => Effect.void,
    currentTimeMillisUnsafe: () => control.now,
    currentTimeMillis: Effect.sync(() => control.now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
  }
}

function makeSlotStore(control: Control): KeyValueStore.KeyValueStore {
  return KeyValueStore.makeStringOnly({
    get: () => Effect.sync(() => control.slotRaw),
    set: (_key, value) => Effect.sync(() => { control.slotRaw = value }),
    remove: () => Effect.sync(() => { control.slotRaw = undefined }),
    clear: Effect.sync(() => { control.slotRaw = undefined }),
    size: Effect.sync(() => (control.slotRaw === undefined ? 0 : 1)),
    keys: Effect.sync(() => (control.slotRaw === undefined ? [] : ["slot"])),
  })
}

function makeBackend(control: Control): FocusBackend["Service"] {
  return {
    apply(block) {
      if (control.cancelling) return Effect.succeed(false)
      return Effect.promise(() => {
        const wait = deferred<boolean>()
        control.gate = { kind: "beforeApply", generation: block.generation, release: wait.resolve, done: control.activeDone }
        const notify = control.onBeforeApply
        control.onBeforeApply = undefined
        notify?.()
        return wait.promise
      })
    },
    read() {
      return Effect.succeed(false)
    },
    clear(block) {
      if (control.cancelling) return Effect.succeed(false)
      return Effect.promise(() => {
        const wait = deferred<boolean>()
        control.gate = { kind: "beforeClear", generation: block.generation, release: wait.resolve, done: control.activeDone }
        const notify = control.onBeforeClear
        control.onBeforeClear = undefined
        notify?.()
        return wait.promise
      })
    },
    installedApps() {
      return Effect.succeed([])
    },
  }
}

function entityOf(key: string): Entity {
  const existing = entities.get(key)
  if (existing !== undefined) return existing
  const control = freshControl()
  const created: Entity = {
    control,
    clock: makeClock(control),
    store: makeSlotStore(control),
    backend: makeBackend(control),
  }
  entities.set(key, created)
  return created
}

function runWithEntity<A, E>(entity: Entity, work: Effect.Effect<A, E, FocusBackend | KeyValueStore.KeyValueStore>): Promise<A> {
  const env = Layer.merge(Layer.succeed(FocusBackend, entity.backend), Layer.succeed(KeyValueStore.KeyValueStore, entity.store))
  return Effect.runPromise(Effect.provideService(Effect.provide(work, env), Clock.Clock, entity.clock))
}

function readSlot(entity: Entity): FocusBlock {
  if (entity.control.slotRaw === undefined) return INITIAL_BLOCK
  return JSON.parse(entity.control.slotRaw) as FocusBlock
}

async function drain(entity: Entity): Promise<void> {
  const { control } = entity
  control.cancelling = true
  const current = control.gate
  control.gate = { kind: "idle" }
  if (current.kind === "beforeApply") {
    current.release(false)
    await current.done
  } else if (current.kind === "beforeClear") {
    current.release(false)
    await current.done
  }
}

async function runGated<A, E>(
  entity: Entity,
  now: number,
  hook: "onBeforeApply" | "onBeforeClear",
  effectWork: Effect.Effect<A, E, FocusBackend | KeyValueStore.KeyValueStore>,
): Promise<"accepted" | "refused"> {
  const { control } = entity
  control.now = now
  const paused = deferred<void>()
  control[hook] = () => paused.resolve()
  const completion = deferred<void>()
  control.activeDone = completion.promise
  const work = runWithEntity(entity, effectWork)
    .then(() => "finished" as const, () => "refused" as const)
    .finally(() => { completion.resolve() })
  const outcome = await Promise.race([paused.promise.then(() => "paused" as const), work])
  control[hook] = undefined
  return outcome === "paused" ? "accepted" : "refused"
}

async function sendRequestBlock(entity: Entity, event: Extract<Event, { type: "requestBlock" }>, by: string): Promise<"accepted" | "refused"> {
  if (entity.control.gate.kind !== "idle") return "refused"
  return runGated(entity, event.now, "onBeforeApply", enableFocus({
    ownerId: From.owner(event.ownerId),
    blockKind: event.blockKind,
    targets: event.targets,
    deadline: event.deadline,
    requestedBy: From.owner(by),
  }))
}

async function sendObserveApplied(entity: Entity, event: Extract<Event, { type: "observeApplied" }>, by: string): Promise<"accepted" | "refused"> {
  const { control } = entity
  if (control.gate.kind !== "beforeApply") return "refused"
  if (by !== "device" || event.generation !== control.gate.generation) return "refused"
  const { release, done } = control.gate
  control.gate = { kind: "idle" }
  release(event.applied)
  await done
  return "accepted"
}

async function sendRequestClear(entity: Entity, event: Extract<Event, { type: "requestClear" }>, by: string): Promise<"accepted" | "refused"> {
  if (entity.control.gate.kind !== "idle" || by === "device") return "refused"
  const current = readSlot(entity)
  const expired = by === "scheduler"
  const actorOwner = expired ? current.ownerId : by
  return runGated(entity, event.now, "onBeforeClear", clearFocus(From.owner(actorOwner), current.blockKind, event.generation, expired))
}

async function sendObserveCleared(entity: Entity, event: Extract<Event, { type: "observeCleared" }>, by: string): Promise<"accepted" | "refused"> {
  const { control } = entity
  if (control.gate.kind !== "beforeClear") return "refused"
  if (by !== "device" || event.generation !== control.gate.generation) return "refused"
  const { release, done } = control.gate
  control.gate = { kind: "idle" }
  release(event.cleared)
  await done
  return "accepted"
}

export const driver: Driver<FocusBlock> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const entity of entities.values()) {
      await drain(entity)
      Object.assign(entity.control, freshControl())
    }
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const entity = entityOf(key)
    const sender = typeof by === "string" ? by : ""
    switch (event.type) {
      case "requestBlock":
        return sendRequestBlock(entity, event, sender)
      case "observeApplied":
        return sendObserveApplied(entity, event, sender)
      case "requestClear":
        return sendRequestClear(entity, event, sender)
      case "observeCleared":
        return sendObserveCleared(entity, event, sender)
    }
  },
  observe(key: string): FocusBlock {
    return readSlot(entityOf(key))
  },
  async [Symbol.asyncDispose]() {
    for (const entity of entities.values()) {
      await drain(entity)
    }
    entities.clear()
  },
}

export const options: Options<FocusBlock> = {
  keys: ["slot-a", "slot-b"],
}
