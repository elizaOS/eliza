export type WalkthroughPhase =
  | "idle"
  | "observing"
  | "planning"
  | "acting"
  | "verifying"
  | "paused_handoff"
  | "completed"
  | "blocked"
  | "failed";

export type HandoffKind =
  | "NeedsPrivateSignIn"
  | "NeedsMFA"
  | "NeedsCaptcha"
  | "NeedsFileUpload"
  | "NeedsCommitApproval"
  | "NeedsUserDisambiguation"
  | "NeedsUntrustedOriginApproval";

export type ConsequenceClass =
  | "observe"
  | "navigate"
  | "stage"
  | "commit"
  | "person_only";

export type DarkPatternKind =
  | "pre-checked-opt-in"
  | "recurring-default"
  | "paid-default-addon"
  | "sponsored-listing"
  | "upsell-modal"
  | "confirmshaming";

export interface DarkPatternFlag {
  readonly kind: DarkPatternKind;
  readonly ref?: string;
  readonly dismissRef?: string;
  readonly targetSelector?: string;
  readonly label?: string | null;
  readonly text: string;
}

export interface ElementConsequenceResult {
  readonly consequenceClass: ConsequenceClass;
  readonly reasons: readonly string[];
  readonly requiresGrant: boolean;
  readonly handoffKind?: HandoffKind;
}

export interface WalkthroughGoal {
  readonly id?: string;
  readonly instruction: string;
  readonly constraints?: readonly string[];
  readonly allowedOrigins?: readonly string[];
  readonly allowSameSiteSubdomains?: boolean;
  readonly maxSteps?: number;
  readonly maxStagnantSteps?: number;
  readonly maxRepeatedActionAttempts?: number;
  readonly autoDismissBlockers?: boolean;
  readonly requireApprovalForCommit?: boolean;
}

export interface FillFieldItem {
  readonly ref: string;
  readonly value: string;
  readonly mode?: "fill" | "select";
}

export type PlannerAction = (
  | { readonly kind: "click"; readonly ref: string; readonly reason: string; readonly expectedEffect?: string }
  | { readonly kind: "fill"; readonly ref: string; readonly text: string; readonly reason: string }
  | { readonly kind: "fill_fields"; readonly fields: readonly FillFieldItem[]; readonly reason: string }
  | { readonly kind: "select"; readonly ref: string; readonly text: string; readonly reason: string }
  | { readonly kind: "scroll"; readonly direction: "up" | "down" | "left" | "right"; readonly ref?: string; readonly reason: string }
  | { readonly kind: "follow"; readonly ref: string; readonly reason: string; readonly expectedEffect?: string }
  | { readonly kind: "dismiss_blocker"; readonly blockerIndex?: number; readonly reason: string }
  | { readonly kind: "go_back"; readonly reason: string }
  | { readonly kind: "request_handoff"; readonly handoffKind: HandoffKind; readonly summary: string; readonly ref?: string; readonly details?: Record<string, unknown>; readonly reason: string }
  | { readonly kind: "ask_user"; readonly question: string; readonly options: readonly string[]; readonly reason: string }
  | { readonly kind: "request_host_port"; readonly port: "file_upload" | "observe_download" | "calendar_reminder" | "verification_channel"; readonly payload: Record<string, unknown>; readonly reason: string }
  | { readonly kind: "complete"; readonly summary: string; readonly quotes: readonly string[]; readonly extractedFacts?: Record<string, unknown> }
  | { readonly kind: "block"; readonly reason: string; readonly handoffKind?: HandoffKind }
) & { readonly note?: string };

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
}

export interface WalkthroughUsageSummary {
  readonly model: string | null;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly plannerCalls: number;
  readonly steps: number;
}

export interface PlannerResult {
  readonly action: PlannerAction | null;
  readonly parseError?: string;
  readonly latencyMs?: number;
  readonly tokenUsage?: TokenUsage | null;
  readonly usage?: TokenUsage | null;
  readonly model?: string | null;
}

export interface WalkthroughPlanner {
  plan(input: Record<string, unknown>): Promise<PlannerResult>;
}

export interface VisualGuidanceOptions {
  readonly enabled?: boolean;
  readonly assistantName?: string;
  readonly goalSummary?: string;
  readonly position?: "bottom" | "top";
  readonly actionPauseMs?: number;
  readonly completePauseMs?: number;
  readonly showHud?: boolean;
  readonly showHighlightRing?: boolean;
  readonly redactSecrets?: readonly string[];
}

export interface WalkthroughGuidanceCue {
  readonly phase: WalkthroughPhase;
  readonly stepIndex: number;
  readonly maxSteps?: number;
  readonly goalSummary?: string;
  readonly narration: string;
  readonly actionKind?: string | null;
  readonly actionTag?: string;
  readonly statusBadge?: string;
  readonly darkPatternBadge?: string;
  readonly targetSelector?: string | null;
  readonly targetNodeId?: string | null;
  readonly targetLabel?: string | null;
  readonly snapshotId?: string | null;
  readonly tone?: "active" | "handoff" | "approval" | "warning" | "success" | "blocked";
  readonly pauseMs?: number;
  readonly ripple?: boolean;
}

export interface BrowserTransport {
  snapshot(options?: { readonly structuredRegions?: boolean; readonly statementRegions?: boolean; readonly taskPolicy?: unknown }): Promise<Record<string, unknown>>;
  execute(command: Record<string, unknown>): Promise<Record<string, unknown>>;
  navigate?(url: string): Promise<void>;
  goBack?(): Promise<void>;
  showGuidance?(cue: WalkthroughGuidanceCue): Promise<void>;
  hideGuidance?(): Promise<void>;
}

export interface WalkthroughHandoff {
  readonly kind: HandoffKind;
  readonly summary: string;
  readonly targetSelector?: string | null;
  readonly targetOrigin?: string;
  readonly targetLabel?: string;
  readonly urlOriginPath?: string;
  readonly accept?: string | null;
  readonly multiple?: boolean;
  readonly options?: readonly string[];
  readonly details?: Record<string, unknown>;
  readonly text?: string;
}

export interface HandoffResolution {
  readonly kind: "approved" | "rejected" | "cancelled" | "pause";
  readonly approved?: boolean;
  readonly commitGrant?: Record<string, unknown>;
  readonly humanCompleted?: boolean;
  readonly answer?: string;
  readonly allowOrigin?: string;
  readonly reason?: string;
}

export interface TrajectoryTelemetryEvent {
  readonly timestamp: string;
  readonly runId: string;
  readonly stepIndex: number;
  readonly phase: WalkthroughPhase;
  readonly urlOriginPath: string;
  readonly domRevision: number;
  readonly candidateCount: number;
  readonly blockerKinds: readonly string[];
  readonly darkPatternFlags: readonly string[];
  readonly plannerActionKind: string | null;
  readonly targetLabel: string | null;
  readonly consequenceClass: ConsequenceClass | null;
  readonly gateVerdict: string;
  readonly handoffKind: HandoffKind | null;
  readonly readbackVerified: boolean | null;
  readonly domChanged: boolean | null;
  readonly urlChanged: boolean | null;
  readonly latencyMs: number;
  readonly tokenUsage: TokenUsage | null;
  readonly usage?: TokenUsage | null;
  readonly cumulativeUsage?: TokenUsage;
  readonly model?: string | null;
  readonly narration?: string | null;
  readonly detail?: string;
}

export interface HostCapabilityPorts {
  onHandoff?(handoff: WalkthroughHandoff): Promise<HandoffResolution>;
  requestFileUpload?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  observeDownload?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  proposeCalendarReminder?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  lookupVerificationChannel?(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  checkOriginSafety?(url: string): Promise<{ readonly safe: boolean; readonly reason?: string }>;
  issueCommitGrant?(details: Record<string, unknown>): Promise<{ readonly approved: boolean; readonly commitGrant?: Record<string, unknown>; readonly humanCompleted?: boolean }>;
  onTelemetry?(event: TrajectoryTelemetryEvent): void | Promise<void>;
}

export interface WalkthroughStepOutcome {
  readonly status: "continue" | "paused" | "completed" | "blocked" | "failed";
  readonly phase: WalkthroughPhase;
  readonly stepIndex: number;
  readonly handoff?: WalkthroughHandoff;
  readonly summary?: string;
  readonly quotes?: readonly string[];
  readonly extractedFacts?: Record<string, unknown> | null;
  readonly quotesVerified?: boolean;
  readonly reason?: string;
  readonly telemetryEvent?: TrajectoryTelemetryEvent;
  readonly state: WalkthroughState;
}

export interface WalkthroughState {
  readonly runId: string;
  readonly phase: WalkthroughPhase;
  readonly stepIndex: number;
  readonly maxSteps: number;
  readonly stagnantSteps: number;
  readonly urlOriginPath: string;
  readonly pendingHandoff: WalkthroughHandoff | null;
  readonly history: readonly Record<string, unknown>[];
  readonly memoryNotes: readonly string[];
  readonly allowedOrigins: readonly string[];
  readonly cumulativeUsage: TokenUsage;
  readonly model: string | null;
}

export interface WalkthroughEngine {
  step(): Promise<WalkthroughStepOutcome>;
  resume(resolution?: HandoffResolution): Promise<WalkthroughStepOutcome>;
  run(): Promise<WalkthroughStepOutcome>;
  getState(): WalkthroughState;
  getUsageSummary(): WalkthroughUsageSummary;
  getTelemetry(): readonly TrajectoryTelemetryEvent[];
  getTelemetryJsonl(): string;
}

export interface BoundedDecisionChoiceRequest {
  readonly goal: string;
  readonly page?: string;
  readonly candidates: readonly { readonly id: string; readonly label: string }[];
}

export interface BoundedDecisionChoiceResponse {
  readonly status: "ok" | "unavailable";
  readonly choice?: string | null;
  readonly confidence?: number;
  readonly probabilities?: Record<string, number>;
  readonly model?: string | null;
  readonly latencyMs?: number;
}

export interface BoundedDecisionRouter {
  readonly mode?: "fast_nav" | "hint" | "off";
  readonly minConfidence?: number;
  decideChoice(request: BoundedDecisionChoiceRequest): Promise<BoundedDecisionChoiceResponse>;
}

export interface ClefDecisionRouterConfig {
  readonly baseUrl: string;
  readonly headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly minConfidence?: number;
  readonly mode?: "fast_nav" | "hint" | "off";
}

export interface OpenAICompatiblePlannerRequest {
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
  readonly input: Record<string, unknown>;
}

export interface OpenAICompatiblePlannerConfig {
  readonly baseUrl: string;
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly responseFormat?: "json_object" | Record<string, unknown> | null;
  readonly enableFallbackResponseFormat?: boolean;
  readonly maxJsonRepairs?: number;
  readonly promptFormat?: "compact" | "json";
  readonly disableReasoning?: boolean;
  readonly reasoningEffort?: string;
  readonly chatTemplateKwargs?: Record<string, unknown>;
  readonly extraBody?: Record<string, unknown>;
  readonly extraHeaders?: Record<string, string>;
  readonly headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  readonly transformRequest?: (
    request: OpenAICompatiblePlannerRequest,
  ) =>
    | Partial<Pick<OpenAICompatiblePlannerRequest, "endpoint" | "headers" | "body">>
    | Promise<Partial<Pick<OpenAICompatiblePlannerRequest, "endpoint" | "headers" | "body">>>;
  readonly transformResponse?: (
    data: unknown,
    input: Record<string, unknown>,
  ) => {
    readonly content?: unknown;
    readonly usage?: TokenUsage | null;
    readonly model?: string | null;
    readonly finishReason?: string | null;
  } | null;
  readonly decisionRouter?: BoundedDecisionRouter;
  readonly systemPromptSuffix?: string;
}

export const WALKTHROUGH_PHASES: readonly WalkthroughPhase[];
export const HANDOFF_KINDS: readonly HandoffKind[];
export const CONSEQUENCE_CLASSES: readonly ConsequenceClass[];

export function redactSensitiveText(input: string, extraSecrets?: readonly string[]): string;
export function stripUrlQuery(rawUrl: string): string;
export function isOriginAllowed(
  targetUrl: string,
  options?: {
    readonly currentOrigin?: string;
    readonly allowedOrigins?: readonly string[];
    readonly allowSameSiteSubdomains?: boolean;
  },
): boolean;
export function classifyElementConsequence(
  element: Record<string, unknown>,
  options?: {
    readonly action?: "click" | "fill" | "select" | "scroll" | "follow";
    readonly hasPaymentCredentialField?: boolean;
    readonly commitPattern?: RegExp | string | null;
  },
): ElementConsequenceResult;
export function detectDarkPatterns(snapshot: Record<string, unknown>): readonly DarkPatternFlag[];
export function sanitizeObservationForPlanner(
  snapshot: Record<string, unknown>,
  options?: {
    readonly maxTextChars?: number;
    readonly maxControls?: number;
    readonly maxCards?: number;
    readonly maxTableRows?: number;
    readonly includeReadOnly?: boolean;
  },
): {
  readonly observation: Record<string, unknown>;
  readonly refToElement: Map<string, Record<string, unknown>>;
  readonly rawIdToShortRef: Map<string, string>;
  readonly hasPaymentCredentialField: boolean;
};
export function formatObservationCompact(
  observation: Record<string, unknown>,
  options?: {
    readonly previousObservation?: Record<string, unknown> | null;
    readonly maxTextChars?: number;
  },
): string;
export function formatPlannerPrompt(
  input: Record<string, unknown>,
  options?: {
    readonly maxTextChars?: number;
  },
): string;
export function parsePlannerAction(
  raw: unknown,
): { readonly ok: true; readonly action: PlannerAction } | { readonly ok: false; readonly error: string };
export function verifyCompletionQuotes(
  quotes: readonly string[],
  snapshotOrCorpus: Record<string, unknown> | readonly (Record<string, unknown> | string)[],
): { readonly verified: boolean; readonly matched: readonly string[]; readonly missing: readonly string[] };
export function formatTelemetryJsonl(
  events: readonly TrajectoryTelemetryEvent[],
  extraSecrets?: readonly string[],
): string;
export interface ClefWalkthroughPlannerConfig {
  readonly endpoint?: string;
  readonly apiKey?: string;
  readonly headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  readonly modelId?: string;
  readonly modelSelector?: string;
  readonly runModel?: (modelId: string, input: Record<string, unknown>) => Promise<unknown>;
  readonly fetch?: typeof globalThis.fetch;
  readonly includeScreenshot?: boolean | (() => Promise<string | null>);
  readonly completionThreshold?: number;
  readonly batchFillConfidence?: number;
  readonly extractCompletion?: (context: {
    readonly goal: string;
    readonly observation: Record<string, unknown>;
    readonly stateText: string;
    readonly chosenFact?: string | null;
  }) => Promise<{
    readonly summary?: string;
    readonly quotes?: readonly string[];
    readonly extractedFacts?: Record<string, unknown> | null;
  } | null>;
  readonly clairicFallback?: WalkthroughPlanner;
  readonly fallbackPlanner?: WalkthroughPlanner;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export function createClefDecisionRouter(config: ClefDecisionRouterConfig): BoundedDecisionRouter;
export function createClefWalkthroughPlanner(config: ClefWalkthroughPlannerConfig): WalkthroughPlanner;
export function createOpenAICompatiblePlanner(config: OpenAICompatiblePlannerConfig): WalkthroughPlanner;
export function createWalkthroughEngine(config: {
  readonly goal: WalkthroughGoal;
  readonly transport: BrowserTransport;
  readonly planner: WalkthroughPlanner;
  readonly ports?: HostCapabilityPorts;
  readonly options?: {
    readonly sanitize?: {
      readonly maxTextChars?: number;
      readonly maxControls?: number;
      readonly maxCards?: number;
      readonly maxTableRows?: number;
      readonly includeReadOnly?: boolean;
    };
    readonly visualGuidance?: boolean | VisualGuidanceOptions;
    readonly redactSecrets?: readonly string[];
  };
}): WalkthroughEngine;
export interface PlaywrightCdpSessionLike {
  send(method: "Page.getFrameTree"): Promise<unknown>;
  send(
    method: "Page.createIsolatedWorld",
    params: { readonly frameId: string; readonly worldName?: string },
  ): Promise<unknown>;
  send(
    method: "Runtime.evaluate",
    params: {
      readonly contextId?: number;
      readonly expression: string;
      readonly returnByValue?: boolean;
      readonly awaitPromise?: boolean;
    },
  ): Promise<unknown>;
  detach(): Promise<void>;
}

export interface PlaywrightPageLike {
  url(): string;
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>;
  goto(url: string, options?: { readonly waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  goBack(options?: { readonly waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  reload?(options?: { readonly waitUntil?: "load" | "domcontentloaded" | "networkidle" | "commit" }): Promise<unknown>;
  context?(): {
    newCDPSession?(page: never): Promise<PlaywrightCdpSessionLike>;
  };
  isClosed?(): boolean;
  waitForTimeout?(timeout: number): Promise<void>;
  waitForLoadState?(
    state?: "load" | "domcontentloaded" | "networkidle",
    options?: { readonly timeout?: number },
  ): Promise<void>;
  once?(event: "download", listener: () => void): unknown;
  once?(event: "close", listener: () => void): unknown;
  on?(event: "request", listener: (req: { resourceType(): string }) => void): unknown;
  on?(event: "requestfinished", listener: (req: { resourceType(): string }) => void): unknown;
  on?(event: "requestfailed", listener: (req: { resourceType(): string }) => void): unknown;
  on?(event: "response", listener: (res: { status(): number; url(): string; request?(): { resourceType?(): string; method?(): string; isNavigationRequest?(): boolean } }) => void): unknown;
  off?(event: "download", listener: () => void): unknown;
  off?(event: "close", listener: () => void): unknown;
  off?(event: "request", listener: (req: { resourceType(): string }) => void): unknown;
  off?(event: "requestfinished", listener: (req: { resourceType(): string }) => void): unknown;
  off?(event: "requestfailed", listener: (req: { resourceType(): string }) => void): unknown;
  off?(event: "response", listener: (res: { status(): number; url(): string; request?(): { resourceType?(): string; method?(): string; isNavigationRequest?(): boolean } }) => void): unknown;
}

export function createPlaywrightWalkthroughTransport(
  page: PlaywrightPageLike,
  options?: {
    readonly allowedOrigins?: readonly string[];
    readonly allowSameSiteSubdomains?: boolean;
    readonly allowNewTabFollow?: boolean;
    readonly maxConsequence?: "observe" | "navigate" | "stage";
    readonly useTaskPolicy?: boolean;
    readonly settleMs?: number;
    readonly networkIdleTimeoutMs?: number;
    readonly networkQuietMs?: number;
    readonly navigationRetries?: number;
    readonly visualGuidance?: boolean | VisualGuidanceOptions;
    readonly actionPauseMs?: number;
    readonly completePauseMs?: number;
  },
): BrowserTransport & { dispose(): void };
