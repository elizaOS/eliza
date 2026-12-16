// spec/os/android/bridge.md, "Story: Admit a bridge call only with current evidence"
import type { ActionJournalPlugin } from "../../src/bridges/definitions/action-journal.ts"
import type { LauncherUpdatePlugin } from "../../src/bridges/definitions/launcher-update.ts"

export interface StagedRow {
  readonly id: string
  readonly kind: string
  readonly target: Record<string, unknown>
  phase: string
  readonly deadline: { readonly expiresAt: number }
}

export interface StagedJournalHost {
  readonly staged: StagedRow[]
  readonly onPending?: () => Promise<void>
  readonly journalReply?: unknown
}

/** @throws {never} */
export function androidJournal(host: StagedJournalHost): ActionJournalPlugin {
  const unused = (): Promise<never> => Promise.reject(new Error("Not a deletion call"))
  return {
    reserve: unused,
    markApplying: unused,
    finish: unused,
    get: unused,
    list: unused,
    dismiss: unused,
    pending: async () => {
      if (host.onPending !== undefined) await host.onPending()
      return host.journalReply ?? { pending: host.staged.map((row) => ({ ...row, window: "open" })) }
    },
    undo: ({ kind, id }) => {
      const row = host.staged.find((one) => one.kind === kind && one.id === id)
      if (row !== undefined && row.phase === "queued") row.phase = "undone"
      return Promise.resolve({ phase: row?.phase ?? "unknown" })
    },
  }
}

export interface Gate {
  readonly passed: Promise<void>
  open(): void
}

/** @throws {never} */
export function gate(): Gate {
  let open = () => {}
  const passed = new Promise<void>((resolve) => { open = resolve })
  return { passed, open: () => open() }
}

/** @throws {never} */
export function stubLauncherUpdatePlugin(overrides: Partial<LauncherUpdatePlugin> = {}): LauncherUpdatePlugin {
  return {
    snapshot: () => Promise.resolve({}),
    checkForUpdate: () => Promise.resolve({}),
    installUpdate: () => Promise.resolve({}),
    updateState: () => Promise.resolve({ idle: true }),
    activateUpdate: () => Promise.resolve(),
    continueUpdate: () => Promise.resolve(),
    openUpdatePermissionSettings: () => Promise.resolve({ status: "opened" }),
    addListener: () => Promise.resolve({ remove: () => Promise.resolve() }),
    ...overrides,
  }
}

export function failErrorTags(cause: { readonly reasons: readonly { readonly _tag: string; readonly error?: unknown }[] }): string[] {
  return cause.reasons.flatMap((r) => {
    if (r._tag !== "Fail" || typeof r.error !== "object" || r.error === null || !("_tag" in r.error)) return []
    return typeof r.error._tag === "string" ? [r.error._tag] : []
  })
}
