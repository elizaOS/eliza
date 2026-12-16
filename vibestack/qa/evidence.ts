import { createHash } from "node:crypto";
import path from "node:path";
import { assertNoSecrets, redactPayload, redactStringSecrets, redactUrl } from "../redact.ts";
import { writeWhole } from "../run.ts";

export interface QaConsoleMessageLike {
  type(): string;
  text(): string;
  location?(): { url?: string; lineNumber?: number; columnNumber?: number };
}

export interface QaResponseLike {
  url(): string;
  status(): number;
  statusText?(): string;
  request?(): { method?(): string; resourceType?(): string };
}

/** Structural Playwright-compatible Page interface (zero runtime dependency on Playwright). */
export interface QaPageLike {
  url?(): string;
  on(event: "pageerror", listener: (error: Error) => void): unknown;
  on(event: "console", listener: (message: QaConsoleMessageLike) => void): unknown;
  on(event: "response", listener: (response: QaResponseLike) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
  evaluate?<R = unknown>(fn: string | ((...args: any[]) => R), ...args: unknown[]): Promise<R>;
  screenshot?(options?: { path?: string; fullPage?: boolean }): Promise<unknown>;
  locator?(selector: string): { ariaSnapshot?(): Promise<string> };
}

export interface QaConsoleError {
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
}

export interface QaFailedRequest {
  url: string;
  status: number;
  statusText?: string;
  method?: string;
  resourceType?: string;
}

export interface QaOverflowFinding {
  kind: "document-overflow" | "element-overflow" | "clipped-text";
  selector: string;
  text?: string;
  overflowPx: number;
  scrollWidth?: number;
  clientWidth?: number;
  scrollHeight?: number;
  clientHeight?: number;
}

export interface QaEmulatorRequestRecord {
  origin: string;
  requests: unknown[];
  error?: string;
}

export interface QaEvidenceBundle {
  storyId: string;
  status: "pass" | "fail";
  timestamp: string;
  url?: string;
  consoleErrors: QaConsoleError[];
  pageErrors: string[];
  failedRequests: QaFailedRequest[];
  overflowFindings: QaOverflowFinding[];
  ariaSnapshot?: string;
  emulatorRequests?: QaEmulatorRequestRecord[];
  screenshotPath?: string;
  notes?: string[];
}

export interface QaProbeOptions {
  /** Minimum HTTP status code recorded as a failed request (default: 400). */
  minErrorStatus?: number;
  /** Ignore failed requests matching any of these URL substrings or patterns. */
  ignoreUrlPatterns?: readonly (string | RegExp)[];
  /** Ignore console errors matching any of these substrings or patterns. */
  ignoreConsolePatterns?: readonly (string | RegExp)[];
  /** Optional custom fetch implementation for fetching emulator `/__control/requests`. */
  fetchImpl?: typeof fetch;
}

export interface QaCollectOptions {
  storyId?: string;
  status?: "pass" | "fail";
  checkOverflow?: boolean;
  captureAriaSnapshot?: boolean;
  screenshotPath?: string;
  emulatorOrigins?: readonly string[];
  emulatorNamespace?: string;
  notes?: readonly string[];
}

export interface QaProbeHandle {
  readonly consoleErrors: readonly QaConsoleError[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly QaFailedRequest[];
  reset(): void;
  collect(options?: QaCollectOptions): Promise<QaEvidenceBundle>;
  detach(): void;
}

export interface StoryFlow<TContext = unknown> {
  id: string;
  title: string;
  stories: readonly [string, ...string[]];
  run(context: TContext): Promise<void> | void;
}

/**
 * Self-contained browser JS snippet detecting horizontal viewport overflow and clipped text elements.
 * Pass to `page.evaluate(OVERFLOW_CHECK_SCRIPT)`.
 */
export const OVERFLOW_CHECK_SCRIPT = `(() => {
  const findings = [];
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const docOverflow = document.documentElement.scrollWidth - vw;
  if (vw > 0 && docOverflow > 1) {
    findings.push({
      kind: "document-overflow",
      selector: "html",
      overflowPx: Math.round(docOverflow),
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: vw,
    });
  }
  const describe = (el) => {
    const testId = el.getAttribute && el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + testId + '"]';
    const tag = (el.tagName || "el").toLowerCase();
    const id = el.id ? "#" + el.id : "";
    const role = el.getAttribute && el.getAttribute("role");
    const label = el.getAttribute && el.getAttribute("aria-label");
    if (role && label) return tag + '[role="' + role + '"][aria-label="' + label.slice(0, 40) + '"]';
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  };
  const scrollerCache = new WeakMap();
  const insideHorizontalScroller = (el) => {
    const chain = [];
    let cur = el.parentElement;
    let found = false;
    while (cur && cur !== document.documentElement) {
      const cached = scrollerCache.get(cur);
      if (cached !== undefined) {
        found = cached;
        break;
      }
      const style = window.getComputedStyle(cur);
      if ((style.overflowX === "auto" || style.overflowX === "scroll") && cur.scrollWidth > cur.clientWidth + 1) {
        scrollerCache.set(cur, true);
        found = true;
        break;
      }
      chain.push(cur);
      cur = cur.parentElement;
    }
    for (const node of chain) scrollerCache.set(node, found);
    return found;
  };
  const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "PATH", "META", "LINK", "HEAD"]);
  const elements = document.querySelectorAll("body *");
  for (const el of elements) {
    if (findings.length >= 50) break;
    if (skipTags.has(el.tagName)) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const text = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    if (vw > 0 && (rect.right > vw + 1 || rect.left < -1) && !insideHorizontalScroller(el)) {
      const overflowPx = Math.round(Math.max(rect.right - vw, -rect.left));
      findings.push({
        kind: "element-overflow",
        selector: describe(el),
        ...(text ? { text } : {}),
        overflowPx,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      });
      continue;
    }
    const clipsX = (style.overflowX === "hidden" || style.overflowX === "clip") && style.textOverflow !== "ellipsis";
    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip";
    const hasDirectText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent && n.textContent.trim().length > 0);
    if (hasDirectText && ((clipsX && el.scrollWidth > el.clientWidth + 2) || (clipsY && el.scrollHeight > el.clientHeight + 2))) {
      const overflowPx = Math.round(Math.max(
        clipsX ? el.scrollWidth - el.clientWidth : 0,
        clipsY ? el.scrollHeight - el.clientHeight : 0,
      ));
      findings.push({
        kind: "clipped-text",
        selector: describe(el),
        ...(text ? { text } : {}),
        overflowPx,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      });
    }
  }
  return findings;
})()`;

function matchesAny(value: string, patterns: readonly (string | RegExp)[] | undefined): boolean {
  if (!patterns?.length) return false;
  return patterns.some((pattern) => {
    if (typeof pattern === "string") return value.includes(pattern);
    pattern.lastIndex = 0;
    return pattern.test(value);
  });
}

/**
 * Attach `pageerror`, `console` (`error`), and `response` (`status >= 400`) probes
 * to any Playwright-compatible page and expose `collect(...)` and `detach()`.
 */
export function attachQaProbes(page: QaPageLike, options: QaProbeOptions = {}): QaProbeHandle {
  const minStatus = options.minErrorStatus ?? 400;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const consoleErrors: QaConsoleError[] = [];
  const pageErrors: string[] = [];
  const failedRequests: QaFailedRequest[] = [];

  const onPageError = (error: Error) => {
    const message = error instanceof Error ? (error.stack || error.message) : String(error);
    pageErrors.push(redactStringSecrets(message));
  };

  const onConsole = (message: QaConsoleMessageLike) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (matchesAny(text, options.ignoreConsolePatterns)) return;
    const loc = message.location?.();
    consoleErrors.push({
      text: redactStringSecrets(text),
      ...(loc?.url ? { url: redactStringSecrets(redactUrl(loc.url)) } : {}),
      ...(loc?.lineNumber !== undefined ? { lineNumber: loc.lineNumber } : {}),
      ...(loc?.columnNumber !== undefined ? { columnNumber: loc.columnNumber } : {}),
    });
  };

  const onResponse = (response: QaResponseLike) => {
    const status = response.status();
    if (status < minStatus) return;
    const rawUrl = response.url();
    if (matchesAny(rawUrl, options.ignoreUrlPatterns)) return;
    const req = response.request?.();
    const statusText = response.statusText?.();
    const method = req?.method?.();
    const resourceType = req?.resourceType?.();
    failedRequests.push({
      url: redactStringSecrets(redactUrl(rawUrl)),
      status,
      ...(statusText ? { statusText } : {}),
      ...(method ? { method } : {}),
      ...(resourceType ? { resourceType } : {}),
    });
  };

  page.on("pageerror", onPageError);
  page.on("console", onConsole);
  page.on("response", onResponse);

  const detach = () => {
    const remove = page.off?.bind(page) ?? page.removeListener?.bind(page);
    if (!remove) return;
    remove("pageerror", onPageError);
    remove("console", onConsole);
    remove("response", onResponse);
  };

  const collect = async (collectOptions: QaCollectOptions = {}): Promise<QaEvidenceBundle> => {
    const notes: string[] = [...(collectOptions.notes ?? [])];
    let overflowFindings: QaOverflowFinding[] = [];
    let ariaSnapshot: string | undefined;
    let emulatorRequests: QaEmulatorRequestRecord[] | undefined;

    if (collectOptions.checkOverflow && page.evaluate) {
      try {
        const result = await page.evaluate<QaOverflowFinding[]>(OVERFLOW_CHECK_SCRIPT);
        if (Array.isArray(result)) overflowFindings = result;
      } catch (error) {
        notes.push(`overflow check failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (collectOptions.captureAriaSnapshot && page.locator) {
      try {
        const snapshot = await page.locator("body").ariaSnapshot?.();
        if (typeof snapshot === "string") ariaSnapshot = snapshot;
      } catch (error) {
        notes.push(`aria snapshot failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    let capturedScreenshotPath: string | undefined;
    if (collectOptions.screenshotPath && page.screenshot) {
      try {
        await page.screenshot({ path: collectOptions.screenshotPath, fullPage: true });
        capturedScreenshotPath = collectOptions.screenshotPath;
      } catch (error) {
        notes.push(`screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (collectOptions.emulatorOrigins?.length && fetchImpl) {
      emulatorRequests = [];
      const ns = collectOptions.emulatorNamespace?.trim();
      for (const origin of collectOptions.emulatorOrigins) {
        const cleanOrigin = origin.replace(/\/+$/, "");
        const reqUrl = ns
          ? `${cleanOrigin}/__control/requests?namespace=${encodeURIComponent(ns)}`
          : `${cleanOrigin}/__control/requests`;
        try {
          const response = await fetchImpl(reqUrl, {
            ...(ns ? { headers: { "x-vibestack-namespace": ns } } : {}),
            signal: AbortSignal.timeout(5_000),
          });
          if (!response.ok) {
            emulatorRequests.push({ origin: cleanOrigin, requests: [], error: `HTTP ${response.status}` });
            continue;
          }
          const payload = await response.json() as unknown;
          const list = Array.isArray(payload)
            ? payload
            : payload && typeof payload === "object" && "requests" in payload && Array.isArray((payload as { requests: unknown[] }).requests)
              ? (payload as { requests: unknown[] }).requests
              : [];
          emulatorRequests.push({
            origin: cleanOrigin,
            requests: redactPayload(list),
          });
        } catch (error) {
          emulatorRequests.push({
            origin: cleanOrigin,
            requests: [],
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const inferredStatus: "pass" | "fail" = collectOptions.status
      ?? (consoleErrors.length || pageErrors.length || failedRequests.length || overflowFindings.length ? "fail" : "pass");
    const pageUrl = page.url?.();

    const bundle: QaEvidenceBundle = {
      storyId: collectOptions.storyId ?? "unknown",
      status: inferredStatus,
      timestamp: new Date().toISOString(),
      ...(pageUrl ? { url: redactStringSecrets(redactUrl(pageUrl)) } : {}),
      consoleErrors: consoleErrors.map((e) => ({ ...e })),
      pageErrors: [...pageErrors],
      failedRequests: failedRequests.map((r) => ({ ...r })),
      overflowFindings,
      ...(ariaSnapshot !== undefined ? { ariaSnapshot } : {}),
      ...(emulatorRequests ? { emulatorRequests } : {}),
      ...(capturedScreenshotPath ? { screenshotPath: capturedScreenshotPath } : {}),
      ...(notes.length ? { notes } : {}),
    };
    return redactPayload(bundle);
  };

  return {
    get consoleErrors() { return consoleErrors; },
    get pageErrors() { return pageErrors; },
    get failedRequests() { return failedRequests; },
    reset() {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      failedRequests.length = 0;
    },
    collect,
    detach,
  };
}

const MAX_SLUG_LENGTH = 96;

function sanitizeSlug(slug: string): string {
  const cleaned = slug
    .replaceAll("\\", "/")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return "story";
  if (cleaned.length <= MAX_SLUG_LENGTH) return cleaned;
  const suffix = createHash("sha256").update(slug).digest("hex").slice(0, 8);
  const prefix = cleaned.slice(0, MAX_SLUG_LENGTH - 9).replace(/-+$/, "");
  return `${prefix}-${suffix}`;
}

export interface WrittenEvidenceBundle {
  evidenceDir: string;
  summaryPath: string;
  bundle: QaEvidenceBundle;
}

/**
 * Redact any sensitive tokens/headers/query params from `bundle` and write
 * `.cache/qa/evidence/<storySlug>/summary.json`.
 */
export function writeEvidenceBundle(root: string, storySlug: string, bundle: QaEvidenceBundle): WrittenEvidenceBundle {
  const safeSlug = sanitizeSlug(storySlug);
  const evidenceRoot = path.join(path.resolve(root), ".cache", "qa", "evidence");
  const evidenceDir = path.resolve(evidenceRoot, safeSlug);
  const rel = path.relative(evidenceRoot, evidenceDir);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`invalid story slug for evidence bundle: ${storySlug}`);
  }
  const summaryPath = path.join(evidenceDir, "summary.json");
  const redacted = redactPayload(bundle);
  assertNoSecrets(redacted, `evidence bundle for ${storySlug}`);
  writeWhole(summaryPath, `${JSON.stringify(redacted, null, 2)}\n`);
  return { evidenceDir, summaryPath, bundle: redacted };
}

export function storyFlowTextWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\ufffc\u{E0001}\u{E0020}-\u{E007F}\u{E0100}-\u{E01EF}]/gu, "").trim().length > 0;
}

/** Declare a typed story-linked QA flow bound to one or more canonical spec stories. */
export function defineStoryFlow<TContext = unknown>(flow: StoryFlow<TContext>): StoryFlow<TContext> {
  if (!storyFlowTextWritten(flow.id)) throw new Error("defineStoryFlow: flow.id must be non-empty");
  if (!storyFlowTextWritten(flow.title)) throw new Error("defineStoryFlow: flow.title must be non-empty");
  if (!Array.isArray(flow.stories) || flow.stories.length === 0 || flow.stories.some((s) => typeof s !== "string" || !storyFlowTextWritten(s))) {
    throw new Error("defineStoryFlow: flow.stories must contain at least one non-empty story citation");
  }
  if (typeof flow.run !== "function") throw new Error("defineStoryFlow: flow.run must be a function");
  return flow;
}
