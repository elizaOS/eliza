// spec/computerUse/sessions.md, "Story: Manage leased computer-use sessions with fresh observations"
import { Deferred, Effect } from "effect"
import type { Driver } from "../../gen/computerUse__sessions.conformance.ts"
import type { Event, SessionMachine, SessionTargetKind } from "../../gen/computerUse__sessions.ts"
import {
  ComputerUseSessionManager,
  LOCAL_HOST_PRINCIPAL,
  toSurface,
  type ComputerUseSessionTargetKind,
} from "../../src/sessions.vibe"

const INITIAL_SESSION: SessionMachine = {
  status: "Closed",
  targetKind: "HostTarget",
  epoch: 0,
  sequence: 0,
  leaseActive: false,
  observationSeq: 0,
  activeActionSeq: 0,
  closedCount: 0,
}

interface ActionHandle {
  readonly gate: Deferred.Deferred<void>
  readonly promise: Promise<unknown>
}

interface KeyState {
  nowMs: number
  readonly manager: ComputerUseSessionManager
  sessionId: string | undefined
  pending: ActionHandle | undefined
}

const states = new Map<string, KeyState>()

function fromSpecTarget(target: SessionTargetKind): ComputerUseSessionTargetKind {
  if (target === "BrowserTarget") return "browser"
  if (target === "SandboxTarget") return "sandbox"
  if (target === "RemoteGuestTarget") return "remote_guest"
  return "host"
}

function getKeyState(key: string): KeyState {
  const existing = states.get(key)
  if (existing) return existing
  const clock = { nowMs: 1_700_000_000_000 }
  const mgr = new ComputerUseSessionManager({ defaultLeaseTtlMs: 30_000, now: () => clock.nowMs })
  const st: KeyState = {
    get nowMs() {
      return clock.nowMs
    },
    set nowMs(value: number) {
      clock.nowMs = value
    },
    manager: mgr,
    sessionId: undefined,
    pending: undefined,
  }
  states.set(key, st)
  return st
}

async function settlePending(st: KeyState): Promise<void> {
  if (!st.pending) return
  const pending = st.pending
  st.pending = undefined
  await Effect.runPromise(Deferred.succeed(pending.gate, undefined)).catch(() => undefined)
  await pending.promise.catch(() => undefined)
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    for (const st of states.values()) {
      await settlePending(st)
    }
    states.clear()
  },
  async dispatch(key: string, event: Event) {
    const st = getKeyState(key)
    const id = st.sessionId
    const cur = id ? st.manager.getMachineState(id) ?? INITIAL_SESSION : INITIAL_SESSION

    if (event.type === "openSession") {
      if (cur.status !== "Closed") return "refused"
      if (!id) {
        const snap = st.manager.create({
          ownerId: LOCAL_HOST_PRINCIPAL,
          target: { kind: fromSpecTarget(event.target) },
          leaseTtlMs: 30_000,
        }, true)
        st.sessionId = snap.id
        return "accepted"
      }
      const res = st.manager.stepMachine(id, event)
      return res.accepted ? "accepted" : "refused"
    }

    if (!id) return "refused"

    if (event.type === "recordObservation") {
      try {
        await st.manager.captureFrame(id, () => Promise.resolve({ mimeType: "image/png", data: "AQID", width: 1, height: 1 }))
        return "accepted"
      } catch {
        return "refused"
      }
    }

    if (event.type === "beginAction") {
      const snap = st.manager.get(id)
      if (!snap || cur.status !== "Idle" || !cur.leaseActive || event.expectedEpoch !== cur.epoch || event.expectedSeq !== cur.sequence) {
        return "refused"
      }
      if (event.requiresObservation && cur.observationSeq === 0) return "refused"
      const started = Effect.runSync(Deferred.make<void>())
      const gate = Effect.runSync(Deferred.make<void>())
      const obsId = snap.lastObservation?.observationId
      const command = event.requiresObservation ? "click" : "screenshot"
      const promise = st.manager.execute(
        id,
        {
          actionId: `act-${cur.sequence + 1}`,
          expectedSequence: event.expectedSeq,
          expectedEpoch: event.expectedEpoch,
          command,
          callerId: LOCAL_HOST_PRINCIPAL,
          surface: toSurface(snap.target.kind),
          ...(event.requiresObservation && obsId ? { observationId: obsId, observationSequence: cur.observationSeq } : {}),
        },
        async () => {
          await Effect.runPromise(Deferred.succeed(started, undefined))
          await Effect.runPromise(Deferred.await(gate))
          return { success: true }
        },
      )
      const winner = await Promise.race([
        Effect.runPromise(Deferred.await(started)).then(() => "started" as const),
        promise.then(() => "done" as const, () => "failed" as const),
      ])
      if (winner !== "started") return "refused"
      st.pending = { gate, promise }
      return "accepted"
    }

    if (event.type === "completeAction") {
      if (cur.status !== "Running" || event.forEpoch !== cur.epoch || event.forActionSeq !== cur.activeActionSeq || !st.pending) {
        return "refused"
      }
      await settlePending(st)
      return "accepted"
    }

    if (event.type === "pauseSession") {
      const out = st.manager.pause(id)
      if (out) await settlePending(st)
      return out ? "accepted" : "refused"
    }

    if (event.type === "resumeSession") {
      const out = st.manager.resume(id)
      return out ? "accepted" : "refused"
    }

    if (event.type === "expireLease") {
      if (cur.status === "Closed" || !cur.leaseActive) return "refused"
      st.nowMs += 60_000
      st.manager.get(id)
      await settlePending(st)
      return "accepted"
    }

    if (event.type === "renewLease") {
      if (cur.status === "Closed" || cur.status === "Stopping" || cur.leaseActive) return "refused"
      const out = st.manager.renewHostLease(id, 30_000)
      return out ? "accepted" : "refused"
    }

    if (event.type === "beginStop") {
      const out = st.manager.stop(id)
      if (out) await settlePending(st)
      return out ? "accepted" : "refused"
    }

    const out = st.manager.close(id)
    if (out) await settlePending(st)
    return out ? "accepted" : "refused"
  },
  observe(key: string): Promise<SessionMachine> {
    const st = getKeyState(key)
    if (!st.sessionId) return Promise.resolve(INITIAL_SESSION)
    return Promise.resolve(st.manager.getMachineState(st.sessionId) ?? INITIAL_SESSION)
  },
  async [Symbol.asyncDispose]() {
    await this.reset()
  },
}

export const options = { keys: ["a", "b"] }
