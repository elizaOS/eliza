// spec/nativeSafariExtension/index.md, "Story: Capture allowed Safari pages while never reading blocked domains"; spec/nativeSafariExtension/index.md, "Story: Propose Safari actions that execute only after owner approval"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeSafariExtension.conformance.ts"
import type { Event, SafariActionKind, SafariActionState } from "../../gen/nativeSafariExtension.ts"
import {
  approveManagedSafariAction,
  currentSafariActionState,
  dismissManagedSafariAction,
  executeManagedSafariAction,
  proposeManagedSafariAction,
  receiveSafariActionEvent,
  resetManagedSafariSlot,
  safariExtensionMachine,
  type SafariActionPayload,
  type SafariExtensionPlugin,
} from "../../src/index.vibe"

interface SafariSlot {
  readonly runtime: ReturnType<typeof makeRuntime>
  allowedDomains: string[]
  blockedDomains: string[]
  readonly port: SafariExtensionPlugin
}

const specKindToBridge: Readonly<Record<SafariActionKind, SafariActionPayload["kind"]>> = {
  SafariNavigate: "navigate",
  SafariClick: "click",
  SafariType: "type",
  SafariSubmit: "submit",
  SafariScroll: "scroll",
  SafariExtract: "extract",
}

function makeRuntime() {
  return ManagedRuntime.make(safariExtensionMachine())
}

function makeSlot(): SafariSlot {
  const slot: SafariSlot = {
    runtime: makeRuntime(),
    allowedDomains: [],
    blockedDomains: [],
    port: {
      getStatus: () => Promise.resolve({
        ok: true,
        engine: "On-Device Deterministic Analyzer ($0)",
        passiveCaptureEnabled: true,
        overlayPillEnabled: true,
        allowedDomains: slot.allowedDomains,
        blockedDomains: slot.blockedDomains,
        activeTabUrl: null,
        activeTabTitle: null,
        capturedCount: 0,
      }),
      getCapturedPages: () => Promise.resolve({ pages: [] }),
      updatePolicy: () => Promise.resolve({ ok: true }),
      enqueueAction: (options) => Promise.resolve({ ok: true, id: options.id ?? "queued" }),
      analyzeActiveTab: () => Promise.resolve({ ok: true, answer: "ok", engine: "test" }),
    },
  }
  return slot
}

const slots = new Map<string, SafariSlot>()

function slotOf(key: string): SafariSlot {
  const existing = slots.get(key)
  if (existing !== undefined) return existing
  const created = makeSlot()
  slots.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const slot = slotOf(key)
  try {
    switch (event.type) {
      case "proposeAction":
        slot.allowedDomains = event.domainAllowed && event.targetDomain !== "" ? [event.targetDomain] : []
        slot.blockedDomains = event.domainBlocked && event.targetDomain !== "" ? [event.targetDomain] : []
        await slot.runtime.runPromise(proposeManagedSafariAction({
          id: event.actionId,
          kind: specKindToBridge[event.kind],
          targetDomain: event.targetDomain,
          reason: "Owner-reviewed Safari action",
          approvedByOwner: false,
        }, slot.port))
        return "accepted"
      case "approveAction":
        await slot.runtime.runPromise(approveManagedSafariAction(event.actionId))
        return "accepted"
      case "executeAction":
        await slot.runtime.runPromise(executeManagedSafariAction(event.actionId))
        return "accepted"
      case "dismissAction":
        await slot.runtime.runPromise(dismissManagedSafariAction(event.actionId))
        return "accepted"
      case "resetSlot":
        await slot.runtime.runPromise(resetManagedSafariSlot())
        return "accepted"
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  } catch {
    return "refused"
  }
}

export const driver: Driver<SafariActionState> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const slot of slots.values()) await slot.runtime.dispose()
    slots.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const slot = slotOf(key)
    try {
      await slot.runtime.runPromise(receiveSafariActionEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const slot = slotOf(key)
    return await slot.runtime.runPromise(currentSafariActionState())
  },
  async [Symbol.asyncDispose]() {
    for (const slot of slots.values()) await slot.runtime.dispose()
    slots.clear()
  },
}

export const options: Options<SafariActionState> = { keys: ["a", "b"] }
