import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redacted, Schema } from "effect";
import { AgentRuntime, NotificationService, satisfiesContextGate, type Action, type AgentNotification, type IAgentRuntime, type Memory, type MessageConnectorRegistration, type NotificationInput, type UUID } from "@elizaos/core";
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
  const settings: Record<string, string> = {
    SLACK_CLIENT_ID: "1111.2222", SLACK_REDIRECT_URI: "app.example://slack/oauth/callback", SLACK_EVENTS_URL: `${slack.origin}/api/slack/events/read`,
  };
  const agentId: UUID = "00000000-0000-4000-8000-000000000001";
  const runtime = new AgentRuntime({ agentId, character: { name: "Eliza", bio: [] }, logLevel: "fatal", settings });
  runtime.registerMessageConnector = (registration: MessageConnectorRegistration) => { connectors.set(registration.accountId ?? "", registration); };
  runtime.unregisterMessageConnector = (_source: string, accountId?: string) => connectors.delete(accountId ?? "");
  runtime.getCache = <T>(key: string) => Promise.resolve(cache.get(key) as T | undefined);
  runtime.setCache = <T>(key: string, value: T) => { cache.set(key, value); return Promise.resolve(true); };
  const inbox = await NotificationService.start(runtime) as NotificationService;
  class RecordedNotices extends NotificationService {
    override async notify(input: NotificationInput): Promise<AgentNotification> {
      notices.push(input);
      return inbox.notify(input);
    }
    override async markReadByGroupKey(groupKey: string): Promise<number> {
      withdrawn.push(groupKey);
      return inbox.markReadByGroupKey(groupKey);
    }
    override list(query?: Parameters<NotificationService["list"]>[0]) {
      return inbox.list(query);
    }
  }
  const recorded = new RecordedNotices(runtime);
  runtime.getService = (<T>(type: string) => (type === NotificationService.serviceType ? recorded : null) as T | null);
  const launch: ModuleContext["launch"] = {
    schema: 1,
    character: { name: "Eliza", system: "Helpful assistant" },
    policy: { actions: { allowed: ["REPLY"] }, plugins: { load: [] } },
    model: { backend: "none" },
    embeddings: "none",
    callerRole: "owner",
  };
  const context: ModuleContext = {
    runtime,
    launch,
    stateDirectory: mkdtempSync(join(tmpdir(), "slack-user-")),
    storageKey: Redacted.make(randomBytes(32).toString("base64")),
    timeZone: "UTC",
    epoch: 1,
    ownerEntityId: agentId,
    binding: () => { throw new Error("unused"); },
    publishEvent: (stream: string, payload: unknown) => { published.push({ stream, payload }); },
  };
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

export const ownerTurn: Memory = {
  id: "00000000-0000-4000-8000-0000000000aa",
  entityId: "00000000-0000-4000-8000-0000000000bb",
  roomId: "00000000-0000-4000-8000-0000000000cc",
  content: { text: "", source: "device" },
};

export async function act(actions: readonly Action[], name: string, runtime: IAgentRuntime, parameters: Record<string, unknown>, signal?: AbortSignal) {
  const action = actions.find((candidate) => candidate.name === name);
  if (action === undefined) throw new Error(`no action ${name}`);
  return action.handler(runtime, ownerTurn, undefined, { parameters, ...(signal === undefined ? {} : { abortSignal: signal }) } as never);
}

const ownerConversation = ["general"];

export async function offered(actions: readonly Action[], runtime: IAgentRuntime): Promise<string[]> {
  const names: string[] = [];
  for (const action of actions) {
    const answer = await act(actions, action.name, runtime, { limit: 1, workspace: "no-such-workspace", query: "none", text: "none" });
    if (satisfiesContextGate(ownerConversation, { contexts: action.contexts }, ["OWNER"]) && answer?.data?.refusal !== "not-connected") names.push(action.name);
  }
  return names.sort();
}
