// spec/network/index.md, "Only the authenticated turn may request a state write or relay"; spec/network/index.md, "A successful Network action requires its own matching receipt"
import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { ActionResult, IAgentRuntime, Memory, State } from "@elizaos/core";
import { Redacted } from "effect";
import type { Driver, Options } from "../../gen/network.conformance.ts";
import type {
  Availability,
  Event,
  MemberTurn,
  NetworkAction,
  NetworkEffect,
  NetworkOperation,
  NetworkOutcome,
} from "../../gen/network.ts";
import { createNetworkEdgePlugin, isoEpochDay, svcVerify } from "../../src/index.vibe";

interface PausedServiceCall {
  readonly path: "/internal/set-state" | "/internal/relay";
  readonly payload: Readonly<Record<string, unknown>>;
  readonly respond: PromiseWithResolvers<unknown>;
}

interface EntitySlot {
  state: NetworkOperation;
  lastOut: NetworkEffect[];
  paused: PausedServiceCall | undefined;
  nextPaused: PromiseWithResolvers<PausedServiceCall> | undefined;
  pendingAction: Promise<ActionResult | undefined> | undefined;
}

const SECRET = "network-conformance-secret-with-32-bytes";
const STATE_NAME: Readonly<Record<Availability, "open" | "busy" | "traveling" | "paused">> = {
  OpenAvailability: "open",
  BusyAvailability: "busy",
  TravelingAvailability: "traveling",
  PausedAvailability: "paused",
};
const AVAILABILITY_FROM_WIRE: Readonly<Record<string, Availability>> = {
  open: "OpenAvailability",
  busy: "BusyAvailability",
  traveling: "TravelingAvailability",
  paused: "PausedAvailability",
};

let server: Server | undefined;
let baseUrl = "";
let runEpoch = 0;
const slots = new Map<string, EntitySlot>();
let activeKeyByRequestId = new Map<string, { readonly epoch: number; readonly key: string }>();

function initialOperation(): NetworkOperation {
  return {
    turn: {
      memberId: "",
      app: "NtwrkApp",
      routeGeneration: 0,
      messageId: "",
      activeItemIds: ["match"],
      messageUnits: [98, 117, 115, 121],
    },
    operation: { tag: "RelayToActiveItem", itemId: "", messageUnits: [] },
    phase: "NetworkCold",
    result: { tag: "NetworkPending" },
  };
}

function slotOf(key: string): EntitySlot {
  let slot = slots.get(key);
  if (!slot) {
    slot = {
      state: initialOperation(),
      lastOut: [],
      paused: undefined,
      nextPaused: undefined,
      pendingAction: undefined,
    };
    slots.set(key, slot);
  }
  return slot;
}

function decodeUnits(units: readonly number[]): string {
  return String.fromCharCode(...units);
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function sameTurn(a: MemberTurn, b: MemberTurn): boolean {
  return (
    a.memberId === b.memberId
    && a.app === b.app
    && a.routeGeneration === b.routeGeneration
    && a.messageId === b.messageId
    && a.activeItemIds.length === b.activeItemIds.length
    && a.activeItemIds.every((v, i) => v === b.activeItemIds[i])
    && sameNumbers(a.messageUnits, b.messageUnits)
  );
}

function sameAction(a: NetworkAction, b: NetworkAction): boolean {
  if (a.tag !== b.tag) return false;
  if (a.tag === "SetAvailability" && b.tag === "SetAvailability") {
    return (
      a.availability === b.availability
      && a.window.begins === b.window.begins
      && a.window.ends === b.window.ends
    );
  }
  if (a.tag === "RelayToActiveItem" && b.tag === "RelayToActiveItem") {
    return a.itemId === b.itemId && sameNumbers(a.messageUnits, b.messageUnits);
  }
  return false;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify(body));
}

async function ensureServer(): Promise<string> {
  if (server) return baseUrl;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const url = req.url ?? "";
      const body = Buffer.concat(chunks).toString("utf8");
      const headers = {
        get: (name: string) => {
          const val = req.headers[name.toLowerCase()];
          return Array.isArray(val) ? (val[0] ?? null) : (val ?? null);
        },
      };
      void svcVerify(SECRET, { method: req.method ?? "POST", path: url, headers, body }).then((verified) => {
        if (!verified.ok) {
          writeJson(res, 401, { error: verified.reason });
          return;
        }
        const entry = activeKeyByRequestId.get(verified.id);
        if (!entry || entry.epoch !== runEpoch || (url !== "/internal/set-state" && url !== "/internal/relay")) {
          writeJson(res, 404, { error: "unknown request" });
          return;
        }
        const parsed: unknown = body.length > 0 ? JSON.parse(body) : {};
        const payload: Readonly<Record<string, unknown>> =
          typeof parsed === "object" && parsed !== null ? (parsed as Readonly<Record<string, unknown>>) : {};
        const slot = slotOf(entry.key);
        const respond = Promise.withResolvers<unknown>();
        const paused: PausedServiceCall = { path: url, payload, respond };
        slot.paused = paused;
        const waiter = slot.nextPaused;
        slot.nextPaused = undefined;
        waiter?.resolve(paused);
        void respond.promise.then((reply) => {
          if (reply === undefined) {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(499, { connection: "close" });
              res.end();
            }
            return;
          }
          writeJson(res, 200, reply);
        });
      });
    });
  });
  server.keepAliveTimeout = 0;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
  return baseUrl;
}

async function cleanupSlot(slot: EntitySlot): Promise<void> {
  slot.paused?.respond.resolve(undefined);
  const pending = slot.pendingAction;
  slot.paused = undefined;
  slot.nextPaused = undefined;
  slot.pendingAction = undefined;
  if (pending) await pending.catch(() => undefined);
}

function outcomeToWire(operation: NetworkAction, result: NetworkOutcome): unknown {
  if (operation.tag === "SetAvailability") {
    const current = STATE_NAME[operation.availability];
    return {
      eventId: result.tag === "AvailabilityCommitted" ? result.eventId : null,
      previous: "open",
      current,
      committedAt: "2026-10-14T00:00:00.000Z",
      replayed: false,
      unchanged: result.tag === "AvailabilityUnchanged",
    };
  }
  if (result.tag === "RelayHeld") return { decision: "hold", senderNotice: "Held.", delivered: false, replayed: false };
  if (result.tag === "RelayBlocked") return { decision: "block", senderNotice: "Blocked.", delivered: false, replayed: false };
  if (result.tag === "RelayNotRequested") return { decision: "none", senderNotice: "None.", delivered: false, replayed: false };
  if (result.tag === "RelayUnconfirmed") return { decision: "pass", senderNotice: "Pending.", delivered: false, replayed: false };
  return { decision: "pass", senderNotice: "Passed on.", delivered: true, replayed: false };
}

function isoDateOrUndefined(epochDay: number): string | undefined {
  return epochDay < 0 ? undefined : new Date(epochDay * 86_400_000).toISOString().slice(0, 10);
}

function operationFromSetStateWire(payload: Readonly<Record<string, unknown>>): NetworkAction {
  const rawState = typeof payload.state === "string" ? payload.state : "";
  const availability = AVAILABILITY_FROM_WIRE[rawState];
  if (availability === undefined) {
    throw new Error(`unexpected wire availability state: ${rawState}`);
  }
  const from = typeof payload.from === "string" ? isoEpochDay(payload.from.slice(0, 10)) : -1;
  const until = typeof payload.until === "string" ? isoEpochDay(payload.until.slice(0, 10)) : -1;
  return { tag: "SetAvailability", availability, window: { begins: from, ends: until } };
}

async function awaitPausedDispatch(
  slot: EntitySlot,
  run: Promise<ActionResult | undefined>,
  waitPaused: PromiseWithResolvers<PausedServiceCall>,
): Promise<PausedServiceCall | undefined> {
  void run.catch(() => undefined);
  slot.pendingAction = run;
  const reached = await Promise.race([
    waitPaused.promise.then((p) => ({ ok: true as const, paused: p })),
    run.then(() => ({ ok: false as const }), () => ({ ok: false as const })),
  ]);
  if (!reached.ok) {
    slot.nextPaused = undefined;
    slot.pendingAction = undefined;
    return undefined;
  }
  return reached.paused;
}

function recordDispatched(slot: EntitySlot, turn: MemberTurn, operation: NetworkAction): "accepted" {
  slot.state = { ...slot.state, operation, phase: "NetworkAwaitingReceipt" };
  slot.lastOut = [{ tag: "SendNetworkRequest", turn: structuredClone(turn), operation: structuredClone(operation) }];
  return "accepted";
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    runEpoch += 1;
    for (const slot of slots.values()) {
      await cleanupSlot(slot);
    }
    slots.clear();
    activeKeyByRequestId = new Map();
    await ensureServer();
  },

  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = slotOf(key);
    slot.lastOut = [];
    const root = await ensureServer();

    if (event.type === "bindNetworkTurn") {
      if (
        by !== "NetworkHost"
        || slot.state.phase !== "NetworkCold"
        || event.turn.memberId === ""
        || event.turn.messageId === ""
        || event.turn.routeGeneration <= 0
      ) {
        return "refused";
      }
      slot.state = { ...slot.state, turn: structuredClone(event.turn), phase: "NetworkReady" };
      return "accepted";
    }

    if (event.type === "setNetworkAvailability") {
      if (by !== "NetworkHost" || slot.state.phase !== "NetworkReady") return "refused";
      const req = event.availabilityRequest;
      const turn = slot.state.turn;
      if (!sameNumbers(req.words.bodyUnits, turn.messageUnits)) return "refused";

      const text = decodeUnits(turn.messageUnits);
      const idempotencyKey = `state:${turn.memberId}:${turn.messageId}`;
      activeKeyByRequestId.set(idempotencyKey, { epoch: runEpoch, key });
      const effectiveBegins = req.words.statedWindow.begins >= 0 ? req.words.statedWindow.begins : req.suggested.begins;
      const effectiveEnds = req.words.statedWindow.ends >= 0 ? req.words.statedWindow.ends : req.suggested.ends;
      const plugin = createNetworkEdgePlugin({
        service: { baseUrl: root, secret: Redacted.make(SECRET) },
        authority: {
          turn,
          channel: "blooio",
          text,
          timeZone: "UTC",
          singlePlayer: false,
        },
        now: () => new Date(req.today * 86_400_000),
      });
      const setStateAction = plugin.actions?.find((a) => a.name === "SET_STATE");
      if (!setStateAction) throw new Error("SET_STATE action missing");
      const message = { id: turn.messageId, content: { text } } as unknown as Memory;
      const waitPaused = Promise.withResolvers<PausedServiceCall>();
      slot.nextPaused = waitPaused;
      const run = setStateAction.handler(
        {} as IAgentRuntime,
        message,
        {} as State,
        {
          parameters: {
            state: STATE_NAME[req.requested],
            evidence: decodeUnits(req.words.quoteUnits),
            ...(isoDateOrUndefined(effectiveBegins) !== undefined ? { from: isoDateOrUndefined(effectiveBegins) } : {}),
            ...(isoDateOrUndefined(effectiveEnds) !== undefined ? { until: isoDateOrUndefined(effectiveEnds) } : {}),
          },
        },
      );
      const pausedCall = await awaitPausedDispatch(slot, run, waitPaused);
      if (!pausedCall) return "refused";
      return recordDispatched(slot, turn, operationFromSetStateWire(pausedCall.payload));
    }

    if (event.type === "relayNetwork") {
      if (by !== "NetworkHost" || slot.state.phase !== "NetworkReady") return "refused";
      const turn = slot.state.turn;
      const text = decodeUnits(turn.messageUnits);
      activeKeyByRequestId.set(turn.messageId, { epoch: runEpoch, key });
      const plugin = createNetworkEdgePlugin({
        service: { baseUrl: root, secret: Redacted.make(SECRET) },
        authority: {
          turn,
          channel: "blooio",
          text,
          timeZone: "UTC",
          singlePlayer: false,
        },
      });
      const relayAction = plugin.actions?.find((a) => a.name === "RELAY");
      if (!relayAction) throw new Error("RELAY action missing");
      const message = { id: turn.messageId, content: { text } } as unknown as Memory;
      const waitPaused = Promise.withResolvers<PausedServiceCall>();
      slot.nextPaused = waitPaused;
      const run = relayAction.handler(
        {} as IAgentRuntime,
        message,
        {} as State,
        { parameters: event.itemId === "" ? {} : { itemId: event.itemId } },
      );
      const pausedCall = await awaitPausedDispatch(slot, run, waitPaused);
      if (!pausedCall) return "refused";
      const wireItemId = typeof pausedCall.payload.itemId === "string" ? pausedCall.payload.itemId : "";
      return recordDispatched(slot, turn, {
        tag: "RelayToActiveItem",
        itemId: wireItemId,
        messageUnits: [...turn.messageUnits],
      });
    }

    if (event.type === "observeNetworkAction") {
      if (
        by !== "NetworkService"
        || slot.state.phase !== "NetworkAwaitingReceipt"
        || !sameTurn(slot.state.turn, event.turn)
        || !sameAction(slot.state.operation, event.operation)
        || !slot.paused
        || !slot.pendingAction
      ) {
        return "refused";
      }
      const resultMatchesOp = event.operation.tag === "SetAvailability"
        ? (event.result.tag === "AvailabilityCommitted" && event.result.eventId !== "")
          || event.result.tag === "AvailabilityUnchanged"
        : (event.result.tag === "RelayDelivered" && event.result.deliveryRequestId !== "")
          || event.result.tag === "RelayHeld"
          || event.result.tag === "RelayBlocked"
          || event.result.tag === "RelayNotRequested"
          || event.result.tag === "RelayUnconfirmed";
      if (!resultMatchesOp) return "refused";
      const paused = slot.paused;
      const pending = slot.pendingAction;
      slot.paused = undefined;
      slot.pendingAction = undefined;
      paused.respond.resolve(outcomeToWire(event.operation, event.result));
      const res = await pending;
      if (event.operation.tag === "SetAvailability") {
        if (!res?.success) {
          throw new Error("SET_STATE failed on valid receipt");
        }
      } else if (res !== undefined) {
        const expectedSuccess = event.result.tag === "RelayDelivered";
        if (res.success !== expectedSuccess) {
          throw new Error(`RELAY result mismatch: expected success=${String(expectedSuccess)}, got ${String(res.success)}`);
        }
      }
      slot.state = { ...slot.state, phase: "NetworkComplete", result: structuredClone(event.result) };
      return "accepted";
    }

    return "refused";
  },

  observe(key: string): NetworkOperation {
    return structuredClone(slotOf(key).state);
  },

  observeOutput(key: string): NetworkEffect[] {
    return structuredClone(slotOf(key).lastOut);
  },

  async [Symbol.asyncDispose]() {
    for (const slot of slots.values()) {
      await cleanupSlot(slot);
    }
    slots.clear();
    if (server) {
      const closing = server;
      server = undefined;
      closing.closeAllConnections();
      await new Promise<void>((resolve) => { closing.close(() => resolve()); });
    }
  },
};

export const options: Options = { keys: ["a", "b"], steps: 20 };
