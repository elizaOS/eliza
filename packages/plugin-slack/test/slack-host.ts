import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redacted, Schema } from "effect";
import { ContextRegistry, NotificationService, satisfiesContextGate, type Action, type IAgentRuntime, type Memory, type MessageConnectorRegistration, type NotificationInput } from "@elizaos/core";
import type { LocalRoute, ModuleContext } from "@elizaos/agent-host";
import type { FakeSlack } from "./fake-slack.ts";

export interface Host {
  readonly runtime: IAgentRuntime;
  readonly context: ModuleContext;
  readonly connectors: Map<string, MessageConnectorRegistration>;
  readonly notices: NotificationInput[];
  readonly withdrawn: string[];
  readonly inbox: NotificationService;
  readonly published: unknown[];
}

export async function hostFor(slack: FakeSlack): Promise<Host> {
  const connectors = new Map<string, MessageConnectorRegistration>();
  const notices: NotificationInput[] = [];
  const withdrawn: string[] = [];
  const published: unknown[] = [];
  const cache = new Map<string, unknown>();
  const recorded = {
    notify: (input: NotificationInput) => { notices.push(input); return inbox.notify(input); },
    markReadByGroupKey: (groupKey: string) => { withdrawn.push(groupKey); return inbox.markReadByGroupKey(groupKey); },
    list: (query: Parameters<NotificationService["list"]>[0]) => inbox.list(query),
  };
  const settings: Record<string, string> = {
    SLACK_CLIENT_ID: "1111.2222", SLACK_REDIRECT_URI: "app.example://slack/oauth/callback", SLACK_EVENTS_URL: `${slack.origin}/api/slack/events/read`,
  };
  const runtime = {
    agentId: "00000000-0000-4000-8000-000000000001",
    contexts: new ContextRegistry(),
    getSetting: (key: string) => settings[key],
    registerMessageConnector: (registration: MessageConnectorRegistration) => { connectors.set(registration.accountId ?? "", registration); },
    unregisterMessageConnector: (_source: string, accountId?: string) => connectors.delete(accountId ?? ""),
    getService: (type: string) => type === "notification" ? recorded : null,
    getCache: (key: string) => Promise.resolve(cache.get(key)),
    setCache: (key: string, value: unknown) => { cache.set(key, value); return Promise.resolve(true); },
    reportError: () => undefined,
  } as unknown as IAgentRuntime;
  const inbox = await NotificationService.start(runtime) as NotificationService;
  const context = {
    runtime, stateDirectory: mkdtempSync(join(tmpdir(), "slack-user-")), storageKey: Redacted.make(randomBytes(32).toString("base64")),
    publishEvent: (stream: string, payload: unknown) => { published.push({ stream, payload }); },
  } as unknown as ModuleContext;
  return { runtime, context, connectors, notices, withdrawn, inbox, published };
}

export function keptAccounts(host: Host): string {
  return readFileSync(join(host.context.stateDirectory, "slack", "accounts.json"), "utf8");
}

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export function decoded<A, I>(schema: Schema.Codec<A, I>, value: unknown): A {
  return Schema.decodeUnknownSync(schema)(value);
}

export async function call(routes: readonly LocalRoute[], method: string, target: string, body?: unknown): Promise<Answer> {
  const url = new URL(target, "http://agent");
  for (const route of routes) {
    if (route.method !== method) continue;
    const names: string[] = [];
    const pattern = new RegExp(`^${route.path.replace(/\{([a-zA-Z]+)\}/g, (_whole, name: string) => { names.push(name); return "([^/]+)"; })}$`);
    const found = pattern.exec(url.pathname);
    if (found === null) continue;
    const parameters = new Map(names.map((name, index) => [name, decodeURIComponent(found[index + 1] ?? "")]));
    const answer = await route.handler({ parameters, query: new Map(new URLSearchParams(url.search.slice(1).replaceAll("+", "%2B"))), headers: new Map(), body, signal: new AbortController().signal });
    return answer instanceof Response ? { status: answer.status, body: (await answer.json()) as unknown } : answer;
  }
  throw new Error(`no route ${method} ${target}`);
}

export interface Served {
  readonly base: string;
  close(): void;
}

export async function serve(routes: readonly LocalRoute[]): Promise<Served> {
  const server = createServer((request, response) => {
    void (async () => {
      let text = "";
      for await (const chunk of request) text += String(chunk);
      const answer = await call(routes, request.method ?? "GET", request.url ?? "/", text === "" ? undefined : JSON.parse(text) as unknown);
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return { base: `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`, close: () => { server.close(); } };
}

export const ownerTurn = {
  id: "00000000-0000-4000-8000-0000000000aa", entityId: "00000000-0000-4000-8000-0000000000bb", roomId: "00000000-0000-4000-8000-0000000000cc",
  content: { text: "", source: "device" },
} as unknown as Memory;

export async function act(actions: readonly Action[], name: string, runtime: IAgentRuntime, parameters: Record<string, unknown>) {
  const action = actions.find((candidate) => candidate.name === name);
  if (action === undefined) throw new Error(`no action ${name}`);
  return action.handler(runtime, ownerTurn, undefined, { parameters } as never);
}

/** The contexts the agent host runs an owner's conversation turn in. */
const ownerConversation = ["general"];

/** The actions that act for the owner now: each passes the gate of the owner's conversation, and, asked for a workspace that does not exist, is not refused as not connected, which only an action with no workspace connected is. */
export async function offered(actions: readonly Action[], runtime: IAgentRuntime): Promise<string[]> {
  const names: string[] = [];
  for (const action of actions) {
    const answer = await act(actions, action.name, runtime, { limit: 1, workspace: "no-such-workspace", query: "none", text: "none" });
    if (satisfiesContextGate(ownerConversation, { contexts: action.contexts }, ["OWNER"]) && answer?.data?.refusal !== "not-connected") names.push(action.name);
  }
  return names.sort();
}
