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
      analyzeActiveTab: () => Promise.resolve({ ok: true, answer: "ok", engine: "test", url: null }),
    },
  }
  return slot
}

const extensions = new Map<string, SafariSlot>()

function extensionFor(key: string): SafariSlot {
  const cached = extensions.get(key)
  if (cached !== undefined) return cached
  const next = makeSlot()
  extensions.set(key, next)
  return next
}

async function clearExtensions() {
  const handles = [...extensions.values()]
  extensions.clear()
  for (const handle of handles) await handle.runtime.dispose()
}

async function runSafariEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const ext = extensionFor(key)
  try {
    switch (event.type) {
      case "proposeAction":
        ext.allowedDomains = event.domainAllowed && event.targetDomain !== "" ? [event.targetDomain] : []
        ext.blockedDomains = event.domainBlocked && event.targetDomain !== "" ? [event.targetDomain] : []
        await ext.runtime.runPromise(proposeManagedSafariAction({
          id: event.actionId,
          kind: specKindToBridge[event.kind],
          targetDomain: event.targetDomain,
          reason: "Owner-reviewed Safari action",
          approvedByOwner: false,
        }, ext.port))
        return "accepted"
      case "approveAction":
        await ext.runtime.runPromise(approveManagedSafariAction(event.actionId))
        return "accepted"
      case "executeAction":
        await ext.runtime.runPromise(executeManagedSafariAction(event.actionId))
        return "accepted"
      case "dismissAction":
        await ext.runtime.runPromise(dismissManagedSafariAction(event.actionId))
        return "accepted"
      case "resetSlot":
        await ext.runtime.runPromise(resetManagedSafariSlot())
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
  reset: clearExtensions,
  dispatch: runSafariEvent,
  async receive(key, raw) {
    const ext = extensionFor(key)
    try {
      await ext.runtime.runPromise(receiveSafariActionEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    return extensionFor(key).runtime.runPromise(currentSafariActionState())
  },
  [Symbol.asyncDispose]: clearExtensions,
}

export const options: Options<SafariActionState> = { keys: ["a", "b"] }
