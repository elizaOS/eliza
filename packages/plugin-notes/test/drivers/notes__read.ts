// spec/notes/read.md, "Story: Search private notes and share only what I select"
import { Deferred, Effect, Exit, Fiber } from "effect";
import type { Driver, Options } from "../../gen/notes__read.conformance.ts";
import type { NoteRead } from "../../gen/notes__read.ts";
import { selectedNotes, type NotesAuthority, type NotesClaim, type NotesOwner, type NotesProposal, type PreparedNotesRead } from "@elizaos/plugin-notes-client";

type View = Pick<NoteRead, "phase" | "generation" | "candidate" | "selected" | "receipt">;
const view = ({ phase, generation, candidate, selected, receipt }: NoteRead): View => ({
  phase,
  generation,
  candidate,
  selected,
  receipt,
});

const OWNER: NotesOwner = {
  ownerId: "owner-1",
  agentId: "agent-1",
  installationId: "inst-1",
  enrollmentId: "enroll-1",
  origin: "https://notes.local",
  scope: "notes.read",
};

const PROPOSAL: NotesProposal = {
  proposalId: "prop-1",
  operationId: "op-1",
  digest: "digest-1",
  owner: OWNER,
};

const CLAIM: NotesClaim = {
  proposalId: "prop-1",
  operationId: "op-1",
  attemptId: 1,
};

const AUTHORITY: NotesAuthority = {
  ...PROPOSAL,
  viewRevision: 1,
  view: "notes",
  foreground: true,
  permitted: true,
};

interface Gate {
  readonly entered: Deferred.Deferred<void>;
  readonly reply: Deferred.Deferred<boolean>;
}

interface Session {
  readonly reader: Effect.Success<ReturnType<typeof selectedNotes>>;
  docRaw: string;
  queryRevision: number;
  reviewGate: Gate | undefined;
  prepareFiber: Fiber.Fiber<PreparedNotesRead, unknown> | undefined;
  prepared: PreparedNotesRead | undefined;
}

const sessions = new Map<string, Session>();

function makeGate(): Gate {
  return {
    entered: Effect.runSync(Deferred.make<void>()),
    reply: Effect.runSync(Deferred.make<boolean>()),
  };
}

function makeDocument(count: number): string {
  const records = Array.from({ length: Math.max(count, 1) }, (_, index) => ({
    id: `note-${index + 1}`,
    kind: "text" as const,
    title: `Match ${index + 1}`,
    body: `Body ${index + 1}`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  return JSON.stringify({
    version: 2,
    collectionId: "11111111-1111-1111-1111-111111111111",
    records,
    deleted: [],
  });
}

function sessionOf(key: string): Session {
  const existing = sessions.get(key);
  if (existing !== undefined) return existing;
  const created = {
    docRaw: makeDocument(1),
    queryRevision: 0,
    reviewGate: undefined as Gate | undefined,
    prepareFiber: undefined as Fiber.Fiber<PreparedNotesRead, unknown> | undefined,
    prepared: undefined as PreparedNotesRead | undefined,
  };
  const reader = Effect.runSync(
    selectedNotes({
      current: () => AUTHORITY,
      readCommitted: () => Effect.succeed({ revision: "rev-1", raw: created.docRaw }),
      choose: (choices) => Effect.succeed(choices[0]?.id),
      review: () =>
        Effect.gen(function* () {
          const gate = created.reviewGate;
          if (gate === undefined) return false;
          yield* Deferred.succeed(gate.entered, undefined);
          return yield* Deferred.await(gate.reply);
        }),
      hasClaim: () => true,
    }),
  );
  const session: Session = Object.assign(created, { reader });
  sessions.set(key, session);
  return session;
}

export const driver: Driver<View> = {
  reset() {
    sessions.clear();
  },
  async dispatch(key, event) {
    const session = sessionOf(key);
    const current = Effect.runSync(session.reader.state());
    switch (event.type) {
      case "startQuery": {
        if (current.phase === "Choosing" || current.phase === "Approved" || event.revision <= 0 || event.candidateId < 0) return "refused";
        session.prepared = undefined;
        session.queryRevision = event.revision;
        if (event.candidateId === 0) {
          session.docRaw = makeDocument(1);
          const outcome = await Effect.runPromise(
            Effect.exit(session.reader.prepare({ type: "notes_query", query: { kind: "title", text: "NO-SUCH-NOTE" } }, PROPOSAL)),
          );
          if (Exit.isFailure(outcome)) return "refused";
          session.prepared = outcome.value;
          return "accepted";
        }
        session.docRaw = makeDocument(event.candidateId);
        const gate = makeGate();
        session.reviewGate = gate;
        session.prepareFiber = Effect.runFork(
          session.reader.prepare({ type: "notes_query", query: { kind: "title", text: `Match ${event.candidateId}` } }, PROPOSAL),
        );
        await Effect.runPromise(Deferred.await(gate.entered));
        return "accepted";
      }
      case "approveShare": {
        if (
          current.phase !== "Choosing"
          || event.noteId !== current.candidate
          || event.generationId !== current.generation
          || event.revision !== session.queryRevision
          || session.reviewGate === undefined
          || session.prepareFiber === undefined
        ) {
          return "refused";
        }
        const gate = session.reviewGate;
        const fiber = session.prepareFiber;
        session.reviewGate = undefined;
        session.prepareFiber = undefined;
        await Effect.runPromise(Deferred.succeed(gate.reply, true));
        const outcome = await Effect.runPromise(Fiber.await(fiber));
        if (Exit.isFailure(outcome)) return "refused";
        session.prepared = outcome.value;
        return "accepted";
      }
      case "finishShare": {
        if (
          current.phase !== "Approved"
          || event.noteId !== current.selected
          || event.generationId !== current.generation
          || event.revision !== session.queryRevision
          || !event.exactFields
          || session.prepared === undefined
        ) {
          return "refused";
        }
        const prepared = session.prepared;
        session.prepared = undefined;
        const outcome = await Effect.runPromise(Effect.exit(prepared.execute(CLAIM)));
        if (Exit.isFailure(outcome) || outcome.value.kind !== "notes_query" || outcome.value.basis === "no-match") return "refused";
        return "accepted";
      }
      case "retireQuery": {
        if (current.phase === "Choosing" && session.reviewGate !== undefined && session.prepareFiber !== undefined) {
          const gate = session.reviewGate;
          const fiber = session.prepareFiber;
          session.reviewGate = undefined;
          session.prepareFiber = undefined;
          await Effect.runPromise(Deferred.succeed(gate.reply, false));
          await Effect.runPromise(Fiber.await(fiber));
          session.queryRevision = 0;
          return "accepted";
        }
        const retired = await Effect.runPromise(session.reader.retire());
        if (!retired) return "refused";
        const stalePrepared = session.prepared;
        session.prepared = undefined;
        session.queryRevision = 0;
        if (stalePrepared !== undefined) {
          const staleOutcome = await Effect.runPromise(Effect.exit(stalePrepared.execute(CLAIM)));
          if (Exit.isSuccess(staleOutcome)) throw new Error("Retired prepared read unexpectedly succeeded");
        }
        return "accepted";
      }
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
  },
  observe(key): View {
    return view(Effect.runSync(sessionOf(key).reader.state()));
  },
};

export const options: Options<View> = { view, keys: ["notes"] };
