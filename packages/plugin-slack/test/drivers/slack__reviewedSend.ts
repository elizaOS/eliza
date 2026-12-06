// spec/slack/reviewedSend.md, "Story: Send what I approved to Slack, once, and tell me what happened"
import { Effect } from "effect"
import type { SlackDraftView, SlackSendOutcome } from "@elizaos/plugin-slack-client"
import type { Driver, Options } from "../../gen/slack__reviewedSend.conformance.ts"
import type { Event, SlackReviewedSend, SlackSendEffect, SlackSendPhase } from "../../gen/slack__reviewedSend.ts"
import { slackDrafts, type SlackDrafts } from "../../src/user/drafts.vibe"
import type { SlackWorkspaces } from "../../src/user/workspace.vibe"

interface Deferred<A> {
  readonly promise: Promise<A>
  readonly resolve: (value: A) => void
}

type Gate =
  | { readonly kind: "idle" }
  | { readonly kind: "sending"; readonly release: (outcome: SlackSendOutcome) => void; readonly done: Promise<void> }
  | { readonly kind: "readingBack"; readonly release: (found: string | undefined) => void; readonly done: Promise<void> }

interface DraftInstance {
  readonly drafts: SlackDrafts
  readonly draftId: string
  gate: Gate
  onSendEntered: (() => void) | undefined
  onReadBackEntered: (() => void) | undefined
  nextFindPosted: string | undefined
  revisions: number
  approved: number
  posts: number
  lastOutput: SlackSendEffect[]
}

const phaseMap: Readonly<Record<SlackDraftView["phase"], SlackSendPhase>> = {
  open: "SlackDraftOpen",
  posting: "SlackPosting",
  sent: "SlackSent",
  not_sent: "SlackNotSent",
  unconfirmed: "SlackUnconfirmed",
  declined: "SlackDeclined",
}

const instances = new Map<string, DraftInstance>()

function deferred<A>(): Deferred<A> {
  let resolve!: (value: A) => void
  const promise = new Promise<A>((res) => { resolve = res })
  return { promise, resolve }
}

async function createInstance(): Promise<DraftInstance> {
  const holder: { current?: DraftInstance } = {}
  let currentApproveDone: Promise<void> = Promise.resolve()

  const workspaces: SlackWorkspaces = {
    conversations: () => Effect.die("unused"),
    conversation: () => Effect.die("unused"),
    info: () => Effect.die("unused"),
    recent: () => Effect.die("unused"),
    selectConversation: () => Effect.die("unused"),
    countSome: () => Effect.die("unused"),
    noteActivity: () => Effect.void,
    history: () => Effect.die("unused"),
    replies: () => Effect.die("unused"),
    rawSince: () => Effect.die("unused"),
    ownerInThread: () => Effect.die("unused"),
    markRead: () => Effect.void,
    lastRead: () => Effect.die("unused"),
    users: () => Effect.die("unused"),
    userName: () => Effect.die("unused"),
    openDirect: () => Effect.die("unused"),
    send: () => Effect.promise(() => {
      const instance = holder.current!
      const wait = deferred<SlackSendOutcome>()
      instance.posts += 1
      instance.gate = { kind: "sending", release: wait.resolve, done: currentApproveDone }
      const notify = instance.onSendEntered
      instance.onSendEntered = undefined
      notify?.()
      return wait.promise
    }),
    uploadFile: () => Effect.die("unused"),
    findPosted: () => Effect.promise(() => {
      const instance = holder.current!
      if (instance.onReadBackEntered !== undefined) {
        const wait = deferred<string | undefined>()
        instance.gate = { kind: "readingBack", release: wait.resolve, done: currentApproveDone }
        const notify = instance.onReadBackEntered
        instance.onReadBackEntered = undefined
        notify()
        return wait.promise
      }
      return Promise.resolve(instance.nextFindPosted)
    }),
    edit: () => Effect.void,
    remove: () => Effect.void,
    react: () => Effect.void,
    search: () => Effect.die("unused"),
    runCommand: () => Effect.die("unused"),
    forget: () => Effect.void,
  }

  const drafts = slackDrafts(workspaces, () => Effect.void)
  const created = await Effect.runPromise(drafts.create({
    accountId: "T1",
    teamName: "Acme",
    channel: "C1",
    destination: "#general",
    text: "initial draft",
  }))

  const instance: DraftInstance = {
    drafts,
    draftId: created.id,
    gate: { kind: "idle" },
    onSendEntered: undefined,
    onReadBackEntered: undefined,
    nextFindPosted: undefined,
    revisions: 1,
    approved: 0,
    posts: 0,
    lastOutput: [],
  }
  holder.current = instance

  const originalApprove = drafts.approve.bind(drafts)
  drafts.approve = (id, revision) => {
    const done = deferred<void>()
    currentApproveDone = done.promise
    return originalApprove(id, revision).pipe(
      Effect.ensuring(Effect.sync(() => { done.resolve() })),
    )
  }

  return instance
}

async function getOrCreate(key: string): Promise<DraftInstance> {
  const existing = instances.get(key)
  if (existing !== undefined) return existing
  const created = await createInstance()
  instances.set(key, created)
  return created
}

async function drain(instance: DraftInstance): Promise<void> {
  const current = instance.gate
  instance.gate = { kind: "idle" }
  if (current.kind === "sending") {
    current.release({ kind: "not_sent", reason: "reset" })
    await current.done
  } else if (current.kind === "readingBack") {
    current.release(undefined)
    await current.done
  }
}

async function observeState(instance: DraftInstance): Promise<SlackReviewedSend> {
  const views = await Effect.runPromise(instance.drafts.list())
  const view = views.find((entry) => entry.id === instance.draftId)
  if (view === undefined) throw new Error(`Missing Slack draft ${instance.draftId}`)
  return {
    phase: phaseMap[view.phase],
    revision: view.revision,
    approved: instance.approved,
    posts: instance.posts,
  }
}

export const driver: Driver & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const instance of instances.values()) {
      await drain(instance)
    }
    instances.clear()
  },
  async dispatch(key: string, event: Event) {
    const instance = await getOrCreate(key)
    instance.lastOutput = []
    if (event.type === "revise") {
      if (instance.gate.kind !== "idle") return "refused"
      try {
        instance.revisions += 1
        await Effect.runPromise(instance.drafts.revise(instance.draftId, `draft revision ${instance.revisions}`))
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "decline") {
      if (instance.gate.kind !== "idle") return "refused"
      try {
        await Effect.runPromise(instance.drafts.decline(instance.draftId))
        return "accepted"
      } catch {
        return "refused"
      }
    }
    if (event.type === "approve") {
      if (instance.gate.kind !== "idle") return "refused"
      const entered = deferred<void>()
      instance.onSendEntered = entered.resolve
      const work = Effect.runPromise(instance.drafts.approve(instance.draftId, event.revision)).then(
        () => "finished" as const,
        () => "refused" as const,
      )
      const outcome = await Promise.race([
        entered.promise.then(() => "paused" as const),
        work,
      ])
      if (outcome === "paused") {
        instance.approved = event.revision
        instance.lastOutput = [{ tag: "PostSlackDraft", revision: event.revision }]
        return "accepted"
      }
      instance.onSendEntered = undefined
      return "refused"
    }
    if (event.type === "posted") {
      if (instance.gate.kind !== "sending") return "refused"
      const { release, done } = instance.gate
      instance.gate = { kind: "idle" }
      release({ kind: "sent", ts: "1700000001.000001" })
      await done
      return "accepted"
    }
    if (event.type === "refused") {
      if (instance.gate.kind !== "sending") return "refused"
      const { release, done } = instance.gate
      instance.gate = { kind: "idle" }
      release({ kind: "not_sent", reason: "channel_not_found" })
      await done
      return "accepted"
    }
    if (event.type === "lost") {
      if (instance.gate.kind !== "sending") return "refused"
      const { release } = instance.gate
      instance.gate = { kind: "idle" }
      const enteredReadBack = deferred<void>()
      instance.onReadBackEntered = enteredReadBack.resolve
      release({ kind: "unconfirmed" })
      await enteredReadBack.promise
      instance.lastOutput = [{ tag: "ReadBackSlackDraft", revision: instance.approved }]
      return "accepted"
    }
    if (event.type === "readBack") {
      if (instance.gate.kind === "readingBack") {
        const { release, done } = instance.gate
        instance.gate = { kind: "idle" }
        release(event.found ? "1700000001.000001" : undefined)
        await done
        return "accepted"
      }
      if (instance.gate.kind !== "idle") return "refused"
      instance.nextFindPosted = event.found ? "1700000001.000001" : undefined
      try {
        await Effect.runPromise(instance.drafts.check(instance.draftId))
        return "accepted"
      } catch {
        return "refused"
      }
    }
    return "refused"
  },
  async observe(key: string): Promise<SlackReviewedSend> {
    return observeState(await getOrCreate(key))
  },
  observeOutput(key: string): Promise<readonly SlackSendEffect[]> {
    return Promise.resolve(instances.get(key)?.lastOutput ?? [])
  },
  async [Symbol.asyncDispose]() {
    for (const instance of instances.values()) {
      await drain(instance)
    }
    instances.clear()
  },
}

export const options: Options = { keys: ["a", "b"] }
