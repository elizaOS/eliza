// spec/os/agentService/channel.md, "Story: Ask the agent only on the routes my app allows"
import type { PluginListenerHandle } from "@capacitor/core";

export interface StartOptions {
  engine?: "auto" | "bun" | "compat";
  bundlePath?: string;
  polyfillPath?: string;
  env?: Record<string, string>;
  argv?: string[];
}

export interface StartResult {
  ok: boolean;
  error?: string;
  bridgeVersion?: string;
}

export interface SendMessageOptions {
  message: string;
  conversationId?: string;
}

export interface SendMessageResult {
  reply: string;
}

export interface GetStatusResult {
  ready: boolean;
  engine?: "bun" | "compat";
  model?: string;
  tokensPerSecond?: number;
  bridgeVersion?: string;
}

export interface CallOptions {
  method: string;
  args?: unknown;
}

export interface CallResult {
  result: unknown;
}

export type AgentStreamEventName =
  | "agentStreamResponse"
  | "agentStreamChunk"
  | "agentStreamComplete";

export interface LocalTtsStatusResult {
  ready: boolean;
  status: "assets-ready" | "engine-ready" | "ready" | "missing" | "unavailable";
  message: string;
  modelId?: string;
  bundleDir?: string;
}

export interface LocalTtsDiagnosticsOptions {
  bundleDir?: string;
  probe?: boolean;
  text?: string;
}

export interface LocalTtsDiagnosticsResult {
  available: boolean;
  selectedBundleDir?: string;
  modelId?: string;
  message?: string;
  [key: string]: unknown;
}

export interface SynthesizeLocalTtsOptions {
  text: string;
  bundleDir?: string;
  speakerPresetId?: string;
  voice?: string;
  voiceId?: string;
  maxSamples?: number;
  play?: boolean;
}

export interface SynthesizeLocalTtsResult {
  audioBase64?: string;
  contentType: "audio/wav";
  sampleRate: number;
  samples: number;
  durationMs: number;
  modelId?: string;
  played?: boolean;
}

export interface ElizaBunRuntimePlugin {
  start(options: StartOptions): Promise<StartResult>;
  sendMessage(options: SendMessageOptions): Promise<SendMessageResult>;
  getStatus(): Promise<GetStatusResult>;
  stop(): Promise<void>;
  getLocalTtsStatus(): Promise<LocalTtsStatusResult>;
  getLocalTtsDiagnostics(options?: LocalTtsDiagnosticsOptions): Promise<LocalTtsDiagnosticsResult>;
  synthesizeLocalTts(options: SynthesizeLocalTtsOptions): Promise<SynthesizeLocalTtsResult>;
  call(options: CallOptions): Promise<CallResult>;
  addListener(
    eventName: AgentStreamEventName,
    listener: (event: unknown) => void,
  ): Promise<PluginListenerHandle>;
}
