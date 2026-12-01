import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { ContextRegistry, type Action, type IAgentRuntime, type Memory, type MessageConnectorRegistration, type NotificationInput } from "@elizaos/core";
import type { LocalRoute, ModuleContext } from "@elizaos/agent-host";
import type { FakeSlack } from "./fake-slack.ts";

export interface Host {
  readonly runtime: IAgentRuntime;
  readonly context: ModuleContext;
  readonly connectors: Map<string, MessageConnectorRegistration>;
  readonly notices: NotificationInput[];
  readonly published: unknown[];
}

export function hostFor(slack: FakeSlack): Host {
  const connectors = new Map<string, MessageConnectorRegistration>();
  const notices: NotificationInput[] = [];
  const published: unknown[] = [];
  const settings: Record<string, string> = {
    SLACK_CLIENT_ID: "1111.2222", SLACK_REDIRECT_URI: "app.example://slack/oauth/callback", SLACK_EVENTS_URL: `${slack.origin}/api/slack/events/read`,
  };
  const runtime = {
    agentId: "00000000-0000-4000-8000-000000000001",
    contexts: new ContextRegistry(),
    getSetting: (key: string) => settings[key],
    registerMessageConnector: (registration: MessageConnectorRegistration) => { connectors.set(registration.accountId ?? "", registration); },
    unregisterMessageConnector: (_source: string, accountId?: string) => connectors.delete(accountId ?? ""),
    getService: (type: string) => type === "notification" ? { notify: (input: NotificationInput) => { notices.push(input); return Promise.resolve(input); } } : null,
  } as unknown as IAgentRuntime;
  const context = {
    runtime, stateDirectory: mkdtempSync(join(tmpdir(), "slack-user-")),
    publishEvent: (stream: string, payload: unknown) => { published.push({ stream, payload }); },
  } as unknown as ModuleContext;
  return { runtime, context, connectors, notices, published };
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
    const answer = await route.handler({ parameters, query: new Map(url.searchParams), headers: new Map(), body, signal: new AbortController().signal });
    return answer instanceof Response ? { status: answer.status, body: (await answer.json()) as unknown } : answer;
  }
  throw new Error(`no route ${method} ${target}`);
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

export async function offered(actions: readonly Action[], runtime: IAgentRuntime): Promise<string[]> {
  const names: string[] = [];
  for (const action of actions) if (await action.validate(runtime, ownerTurn)) names.push(action.name);
  return names.sort();
}
