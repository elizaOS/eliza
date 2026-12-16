import {
  asRecord,
  asString,
  createEmulatorControlClient,
  createEmulatorServer,
  sendJson,
  type FaultRuleInput,
  type RecordedRequest,
  type RunningEmulator,
} from "vibestack/emulate";

export interface PostedChatMessage {
  readonly id: string;
  readonly handle: string;
  readonly text: string;
  readonly namespace: string;
}

export interface ChatEmulatorState {
  messages: PostedChatMessage[];
  nextId: number;
}

export interface ChatHttpResponse {
  readonly status: number;
  readonly retryAfter?: number;
  readonly body: unknown;
}

export async function startChatEmulator(): Promise<RunningEmulator<ChatEmulatorState>> {
  return createEmulatorServer<ChatEmulatorState>({
    createInitial: () => ({
      messages: [],
      nextId: 1,
    }),
    onRequest: (req, res, ctx) => {
      const state = ctx.getState();

      if (req.method === "POST" && req.pathname === "/v1/chat/messages") {
        const body = asRecord(req.body);
        const handle = asString(body?.handle);
        const text = asString(body?.text);
        if (!handle || !text) {
          sendJson(res, 400, { error: "invalid_chat_message" });
          return;
        }
        const entry: PostedChatMessage = {
          id: `msg_${state.nextId}`,
          handle,
          text,
          namespace: ctx.namespace,
        };
        state.nextId += 1;
        state.messages.push(entry);
        sendJson(res, 201, { ok: true, message: entry });
        return;
      }

      if (req.method === "GET" && req.pathname === "/v1/chat/messages") {
        sendJson(res, 200, { messages: state.messages });
        return;
      }

      sendJson(res, 404, { error: "not_found", path: req.pathname });
    },
  });
}

export async function postChatWebhook(
  origin: string,
  handle: string,
  text: string,
  namespace?: string,
): Promise<ChatHttpResponse> {
  const res = await fetch(`${origin}/v1/chat/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(namespace ? { "x-vibestack-namespace": namespace } : {}),
    },
    body: JSON.stringify({ handle, text }),
  });
  const retryAfterHeader = res.headers.get("retry-after");
  const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;
  return {
    status: res.status,
    ...(retryAfter !== undefined && Number.isFinite(retryAfter) ? { retryAfter } : {}),
    body: await res.json(),
  };
}

export async function armChatFault(origin: string, fault: FaultRuleInput): Promise<void> {
  await createEmulatorControlClient(origin, fault.namespace).armFault(fault);
}

export async function listChatControlRequests(
  origin: string,
  query = "",
): Promise<readonly RecordedRequest[]> {
  const search = new URLSearchParams(query);
  const namespace = search.get("namespace") ?? undefined;
  const pathFilter = search.get("path") ?? undefined;
  const methodFilter = search.get("method") ?? undefined;
  return createEmulatorControlClient(origin).requests({
    ...(pathFilter ? { path: pathFilter } : {}),
    ...(methodFilter ? { method: methodFilter } : {}),
    ...(namespace ? { namespace } : {}),
  });
}

export async function listPostedChatMessages(
  origin: string,
  namespace?: string,
): Promise<readonly PostedChatMessage[]> {
  const res = await fetch(`${origin}/v1/chat/messages`, {
    headers: namespace ? { "x-vibestack-namespace": namespace } : undefined,
  });
  const payload = await res.json();
  const messages = asRecord(payload)?.messages;
  if (res.status !== 200 || !Array.isArray(messages)) {
    throw new Error(`failed to read posted chat messages (${res.status})`);
  }
  return messages as readonly PostedChatMessage[];
}
