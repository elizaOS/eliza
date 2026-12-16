// spec/telegram/chats.md, "Story: Browse and search my Telegram chats"; spec/telegram/conversation.md, "Story: Read and write a Telegram conversation"
import { Effect } from "effect"
import {
  telegramAccountClient, TelegramAccountUnreachable,
  type TelegramAccountClient, type TelegramAccountReply,
} from "../src/index.vibe"

export interface PendingCall<M> {
  readonly meta: M
  readonly resolve: (reply: TelegramAccountReply | Error) => void
  done: Promise<boolean>
}

export interface ScreenHandle<S, E> {
  view(): Effect.Effect<{ readonly state: S }>
  send(event: E): Effect.Effect<boolean>
  can(event: E): Effect.Effect<boolean>
}

export interface ScreenSession<S, E, R, M> {
  readonly screen: ScreenHandle<S, E>
  readonly reads: Map<number, PendingCall<R>>
  readonly writes: Map<number, PendingCall<M>>
  onRequest: (() => void) | undefined
}

export function createScreenSessions<S, E, R, M>(config: {
  readonly makeScreen: (client: TelegramAccountClient) => Effect.Effect<ScreenHandle<S, E>>
  readonly onRequest: (
    path: string,
    body: unknown,
    state: S,
    pauseRead: (id: number, meta: R) => Effect.Effect<TelegramAccountReply, TelegramAccountUnreachable>,
    pauseWrite: (id: number, meta: M) => Effect.Effect<TelegramAccountReply, TelegramAccountUnreachable>,
  ) => Effect.Effect<TelegramAccountReply, TelegramAccountUnreachable>
  readonly readId: (state: S) => number
  readonly writeId: (state: S) => number
}) {
  const sessions = new Map<string, ScreenSession<S, E, R, M>>()

  function pauseIn<T>(
    bag: Map<number, PendingCall<T>>,
    session: ScreenSession<S, E, R, M>,
    id: number,
    meta: T,
  ): Effect.Effect<TelegramAccountReply, TelegramAccountUnreachable> {
    let resolve!: (reply: TelegramAccountReply | Error) => void
    const wait = new Promise<TelegramAccountReply | Error>((res) => { resolve = res })
    bag.set(id, { meta, resolve, done: Promise.resolve(true) })
    const notify = session.onRequest
    session.onRequest = undefined
    notify?.()
    return Effect.promise(() => wait).pipe(
      Effect.flatMap((reply) => reply instanceof Error
        ? Effect.fail(new TelegramAccountUnreachable({ reason: reply.message }))
        : Effect.succeed(reply)),
    )
  }

  function createSession(): ScreenSession<S, E, R, M> {
    const reads = new Map<number, PendingCall<R>>()
    const writes = new Map<number, PendingCall<M>>()
    const holder: { screen?: ScreenHandle<S, E> } = {}
    const session: ScreenSession<S, E, R, M> = {
      get screen() { return holder.screen! },
      reads,
      writes,
      onRequest: undefined,
    }
    const client = telegramAccountClient({
      request: (_method, path, body) => Effect.suspend(() => config.onRequest(
        path,
        body,
        Effect.runSync(holder.screen!.view()).state,
        (id, meta) => pauseIn(reads, session, id, meta),
        (id, meta) => pauseIn(writes, session, id, meta),
      )),
    })
    holder.screen = Effect.runSync(config.makeScreen(client))
    return session
  }

  function sessionOf(key: string): ScreenSession<S, E, R, M> {
    let session = sessions.get(key)
    if (session === undefined) {
      session = createSession()
      sessions.set(key, session)
    }
    return session
  }

  async function reset(): Promise<void> {
    for (const session of sessions.values()) {
      for (const entry of session.reads.values()) entry.resolve(new Error("reset"))
      for (const entry of session.writes.values()) entry.resolve(new Error("reset"))
      const waits = [...session.reads.values(), ...session.writes.values()].map((item) => item.done)
      session.reads.clear()
      session.writes.clear()
      await Promise.allSettled(waits)
    }
    sessions.clear()
  }

  async function startRequest(
    session: ScreenSession<S, E, R, M>,
    event: E,
    kind: "read" | "write",
  ): Promise<"accepted" | "refused"> {
    let notifyPaused!: () => void
    const paused = new Promise<void>((res) => { notifyPaused = res })
    session.onRequest = notifyPaused
    const work = Effect.runPromise(session.screen.send(event))
    const outcome = await Promise.race([
      paused.then(() => "paused" as const),
      work.then((ok) => ok ? "done" as const : "refused" as const),
    ])
    session.onRequest = undefined
    if (outcome === "refused") return "refused"
    if (outcome === "paused") {
      const state = Effect.runSync(session.screen.view()).state
      const entry = kind === "read"
        ? session.reads.get(config.readId(state))
        : session.writes.get(config.writeId(state))
      if (entry !== undefined) entry.done = work
    }
    return "accepted"
  }

  async function resolvePending<T>(
    session: ScreenSession<S, E, R, M>,
    bag: Map<number, PendingCall<T>>,
    id: number,
    event: E,
    replyOf: (pending: PendingCall<T>) => TelegramAccountReply | Error,
  ): Promise<"accepted" | "refused"> {
    if (!Effect.runSync(session.screen.can(event))) return "refused"
    const pending = bag.get(id)
    if (pending === undefined) return "refused"
    bag.delete(id)
    pending.resolve(replyOf(pending))
    await pending.done
    return "accepted"
  }

  function observe(key: string): S {
    return Effect.runSync(sessionOf(key).screen.view()).state
  }

  return { sessionOf, reset, startRequest, resolvePending, observe }
}
