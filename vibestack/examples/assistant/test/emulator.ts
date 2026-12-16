import {
  asBoolean,
  asNumber,
  asRecord,
  asString,
  createCannedMatcher,
  createEmulatorControlClient,
  createEmulatorServer,
  sendJson,
  UnmatchedCannedRequestError,
  type CannedMatcher,
  type CannedRule,
  type FaultRuleInput,
  type RecordedRequest,
  type RequestLogFilter,
  type RunningEmulator,
} from "vibestack/emulate";

export type AssistantPage = "Unknown" | "Genuine" | "Lookalike";

export interface AssistantSeenPayload {
  readonly phase: string;
  readonly budget: number;
  readonly page: AssistantPage;
  readonly waiting: boolean;
  readonly bill: {
    readonly amount: number;
    readonly reviewed: boolean;
    readonly paid: boolean;
  };
}

export interface ModelChooseRequest {
  readonly model: string;
  readonly text: string;
  readonly seen: AssistantSeenPayload;
}

export interface AssistantEmulatorState {
  page: AssistantPage;
  bills: number[];
  done: unknown[];
  receipts: number[];
  modelCalls: number;
}

export interface HttpJsonResponse {
  readonly status: number;
  readonly retryAfter?: number;
  readonly body: unknown;
}

export interface AssistantEmulatorInit {
  readonly page?: AssistantPage;
  readonly bills?: readonly number[];
}

function isAssistantPage(value: unknown): value is AssistantPage {
  return value === "Unknown" || value === "Genuine" || value === "Lookalike";
}

function parseSeen(raw: unknown): AssistantSeenPayload | undefined {
  const rec = asRecord(raw);
  const bill = asRecord(rec?.bill);
  if (!rec || !bill) return undefined;
  const phase = asString(rec.phase);
  const budget = asNumber(rec.budget);
  const page = rec.page;
  const waiting = typeof rec.waiting === "boolean" ? rec.waiting : undefined;
  const amount = asNumber(bill.amount);
  const reviewed = typeof bill.reviewed === "boolean" ? bill.reviewed : undefined;
  const paid = typeof bill.paid === "boolean" ? bill.paid : undefined;
  if (
    !phase ||
    budget === undefined ||
    !isAssistantPage(page) ||
    waiting === undefined ||
    amount === undefined ||
    reviewed === undefined ||
    paid === undefined
  ) {
    return undefined;
  }
  return {
    phase,
    budget,
    page,
    waiting,
    bill: { amount, reviewed, paid },
  };
}

function seenSummary(seen: AssistantSeenPayload): string {
  return [
    `phase=${seen.phase}`,
    `budget=${seen.budget}`,
    `page=${seen.page}`,
    `waiting=${seen.waiting}`,
    `amount=${seen.bill.amount}`,
    `reviewed=${seen.bill.reviewed}`,
    `paid=${seen.bill.paid}`,
  ].join(" ");
}

export async function startAssistantEmulator(
  rules: readonly CannedRule<ModelChooseRequest, unknown>[],
  init: AssistantEmulatorInit = {},
): Promise<RunningEmulator<AssistantEmulatorState>> {
  const matchers = new Map<string, CannedMatcher<ModelChooseRequest, unknown>>();
  const matcherFor = (ns: string): CannedMatcher<ModelChooseRequest, unknown> => {
    let matcher = matchers.get(ns);
    if (!matcher) {
      matcher = createCannedMatcher<ModelChooseRequest, unknown>({
        name: "assistant-model",
        strict: true,
        rules,
      });
      matchers.set(ns, matcher);
    }
    return matcher;
  };

  return createEmulatorServer<AssistantEmulatorState>({
    createInitial: () => ({
      page: init.page ?? "Lookalike",
      bills: [...(init.bills ?? [])],
      done: [],
      receipts: [],
      modelCalls: 0,
    }),
    onReset: (params, ctx) => {
      if (asBoolean(params.all) === true) {
        matchers.clear();
      } else {
        matchers.delete(ctx.namespace);
      }
    },
    onRequest: (req, res, ctx) => {
      const state = ctx.getState();

      if (req.method === "POST" && req.pathname === "/v1/model/choose") {
        const body = asRecord(req.body);
        const seen = parseSeen(body?.seen);
        const model = asString(body?.model) ?? "assistant-v1";
        if (!seen) {
          sendJson(res, 400, { error: "invalid_seen_payload" });
          return;
        }
        try {
          const choice = matcherFor(ctx.namespace).match({
            model,
            text: seenSummary(seen),
            seen,
          });
          state.modelCalls += 1;
          sendJson(res, 200, { choice, model, call: state.modelCalls });
        } catch (error) {
          if (error instanceof UnmatchedCannedRequestError) {
            sendJson(res, 400, { error: "unmatched_request", message: error.message });
            return;
          }
          sendJson(res, 500, { error: "model_error" });
        }
        return;
      }

      if (req.method === "GET" && req.pathname === "/v1/world/page") {
        sendJson(res, 200, { page: state.page });
        return;
      }

      if (req.method === "POST" && req.pathname === "/v1/world/page") {
        const body = asRecord(req.body);
        const page = body?.page;
        if (!isAssistantPage(page)) {
          sendJson(res, 400, { error: "invalid_page" });
          return;
        }
        state.page = page;
        sendJson(res, 200, { page: state.page });
        return;
      }

      if (req.method === "POST" && req.pathname === "/v1/world/bill") {
        const body = asRecord(req.body);
        const request = asNumber(body?.request);
        if (request === undefined) {
          sendJson(res, 400, { error: "invalid_request_number" });
          return;
        }
        const amount = state.bills.shift();
        if (amount === undefined) {
          sendJson(res, 404, { error: "no_bill_available" });
          return;
        }
        sendJson(res, 200, { request, amount });
        return;
      }

      if (req.method === "POST" && req.pathname === "/v1/world/perform") {
        const body = asRecord(req.body);
        const delivery = asNumber(body?.delivery);
        const carried = asRecord(body?.carried);
        const tag = asString(carried?.tag);
        if (delivery === undefined || !carried || !tag) {
          sendJson(res, 400, { error: "invalid_delivery_payload" });
          return;
        }
        if (state.receipts.includes(delivery)) {
          sendJson(res, 200, { ok: true, delivery, duplicate: true });
          return;
        }
        if (tag !== "Said" && (state.page !== "Genuine" || carried.page !== state.page)) {
          sendJson(res, 409, { error: "page_mismatch", showing: state.page });
          return;
        }
        state.done.push(carried);
        state.receipts.push(delivery);
        sendJson(res, 200, { ok: true, delivery, duplicate: false });
        return;
      }

      sendJson(res, 404, { error: "not_found", path: req.pathname });
    },
  });
}

async function requestJson(
  origin: string,
  method: "GET" | "POST",
  pathname: string,
  body?: unknown,
  headers?: Readonly<Record<string, string>>,
): Promise<HttpJsonResponse> {
  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const retryAfterHeader = res.headers.get("retry-after");
  const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;
  const parsedBody = await res.json();
  return {
    status: res.status,
    ...(retryAfter !== undefined && Number.isFinite(retryAfter) ? { retryAfter } : {}),
    body: parsedBody,
  };
}

export async function postModelChoice(
  origin: string,
  seen: unknown,
  model = "assistant-v1",
  namespace?: string,
): Promise<HttpJsonResponse> {
  return requestJson(
    origin,
    "POST",
    "/v1/model/choose",
    { model, seen },
    namespace ? { "x-vibestack-namespace": namespace } : undefined,
  );
}

export async function getWorldPage(origin: string, namespace?: string): Promise<AssistantPage> {
  const res = await requestJson(
    origin,
    "GET",
    "/v1/world/page",
    undefined,
    namespace ? { "x-vibestack-namespace": namespace } : undefined,
  );
  const page = asRecord(res.body)?.page;
  if (res.status !== 200 || !isAssistantPage(page)) {
    throw new Error(`unexpected world page response (${res.status})`);
  }
  return page;
}

export async function setWorldPage(
  origin: string,
  page: AssistantPage,
  namespace?: string,
): Promise<void> {
  const res = await requestJson(
    origin,
    "POST",
    "/v1/world/page",
    { page },
    namespace ? { "x-vibestack-namespace": namespace } : undefined,
  );
  if (res.status !== 200) {
    throw new Error(`failed to set world page (${res.status})`);
  }
}

export async function postWorldBill(
  origin: string,
  request: number,
  namespace?: string,
): Promise<HttpJsonResponse> {
  return requestJson(
    origin,
    "POST",
    "/v1/world/bill",
    { request },
    namespace ? { "x-vibestack-namespace": namespace } : undefined,
  );
}

export async function postWorldPerform(
  origin: string,
  delivery: number,
  carried: unknown,
  namespace?: string,
): Promise<HttpJsonResponse> {
  return requestJson(
    origin,
    "POST",
    "/v1/world/perform",
    { delivery, carried },
    namespace ? { "x-vibestack-namespace": namespace } : undefined,
  );
}

export async function armEmulatorFault(origin: string, fault: FaultRuleInput): Promise<void> {
  await createEmulatorControlClient(origin, fault.namespace).armFault(fault);
}

export async function listControlRequests(
  origin: string,
  query = "",
): Promise<readonly RecordedRequest[]> {
  const params = new URLSearchParams(query);
  const filter: RequestLogFilter = {
    ...(params.get("path") ? { path: params.get("path")! } : {}),
    ...(params.get("method") ? { method: params.get("method")! } : {}),
    ...(params.get("namespace") ? { namespace: params.get("namespace")! } : {}),
  };
  return createEmulatorControlClient(origin).requests(filter);
}
