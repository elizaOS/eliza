// spec/webSearch/index.md, "Story: Search the web through my selected profile"
import type { IAgentRuntime } from "@elizaos/core";
import type { Driver } from "../../gen/webSearch.conformance.ts";
import type { BrowserSelection, Event, Search } from "../../gen/webSearch.ts";
import { startBrowserFirstSearch, type BrowserFirstSearchRun } from "../../src/index.vibe";

interface PendingGate<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
  settled: boolean;
}

function makeGate<T>(): PendingGate<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => undefined);
  const gate: PendingGate<T> = {
    promise,
    settled: false,
    resolve(value) {
      if (gate.settled) return;
      gate.settled = true;
      resolve(value);
    },
    reject(error) {
      if (gate.settled) return;
      gate.settled = true;
      reject(error);
    },
  };
  return gate;
}

function selectionToCache(selection: BrowserSelection): unknown {
  if (selection.tag === "Disabled") return { disabled: true };
  if (selection.tag === "Missing") return undefined;
  if (selection.tag === "Invalid") return { targetId: "", profileId: "invalid" };
  return { targetId: selection.targetId, profileId: selection.profileId };
}

class WebSearchHarness {
  private run: BrowserFirstSearchRun | undefined;
  private openGate: PendingGate<unknown> | undefined;
  private openEntered: PendingGate<void> | undefined;
  private snapshotGate: PendingGate<unknown> | undefined;
  private snapshotEntered: PendingGate<void> | undefined;
  private keylessGate: PendingGate<Response> | undefined;
  private keylessEntered: PendingGate<void> | undefined;
  private currentQuery = "";

  observe(): Search {
    if (!this.run) {
      return { phase: "Unsent", query: "", route: { tag: "RefuseSearch" }, tabId: "", hits: 0 };
    }
    return this.run.state();
  }

  cleanup(): void {
    this.openGate?.reject(new Error("reset"));
    this.snapshotGate?.reject(new Error("reset"));
    this.keylessGate?.reject(new Error("reset"));
    this.openGate = undefined;
    this.openEntered = undefined;
    this.snapshotGate = undefined;
    this.snapshotEntered = undefined;
    this.keylessGate = undefined;
    this.keylessEntered = undefined;
    this.run = undefined;
    this.currentQuery = "";
  }

  private async settleOutcome(): Promise<"accepted" | "refused"> {
    if (!this.run) return "refused";
    await this.run.result.catch(() => undefined);
    const next = this.observe();
    return next.phase === "Found" || next.phase === "NoHits" ? "accepted" : "refused";
  }

  async dispatch(event: Event): Promise<"accepted" | "refused"> {
    const current = this.observe();

    if (event.type === "dispatchSearch") {
      if (current.phase !== "Unsent") return "refused";
      if (event.query === "" || event.queryUnits <= 0 || event.queryUnits > 2048) {
        const badQuery = event.queryUnits > 2048 ? "x".repeat(2049) : "";
        const runtime = this.buildRuntime(event.selection, event.targetReady);
        const attempt = startBrowserFirstSearch(runtime, badQuery, {
          ...(event.supportsFilters ? {} : { type: "news" }),
          fetchImpl: () => Promise.reject(new Error("should not call fetch")),
        });
        await attempt.result.catch(() => undefined);
        return "refused";
      }
      this.currentQuery = event.query;
      this.openGate = makeGate<unknown>();
      this.openEntered = makeGate<void>();
      this.snapshotGate = makeGate<unknown>();
      this.snapshotEntered = makeGate<void>();
      this.keylessGate = makeGate<Response>();
      this.keylessEntered = makeGate<void>();
      const runtime = this.buildRuntime(event.selection, event.targetReady);
      this.run = startBrowserFirstSearch(runtime, event.query, {
        ...(event.supportsFilters ? {} : { type: "news" }),
        fetchImpl: () => {
          this.keylessEntered?.resolve(undefined);
          return this.keylessGate!.promise;
        },
      });
      const done = this.run.result.catch(() => undefined);
      await Promise.race([this.openEntered.promise, this.keylessEntered.promise, done]);
      return this.run.state().phase === "Unsent" ? "refused" : "accepted";
    }

    if (event.type === "openSearchTab") {
      if (
        current.phase !== "Opening" ||
        current.route.tag !== "Browser" ||
        current.route.target !== event.targetId ||
        current.route.profile !== event.profileId ||
        event.tabId === "" ||
        !this.openGate ||
        !this.snapshotEntered ||
        !this.run
      ) {
        return "refused";
      }
      this.openGate.resolve({
        targetId: event.targetId,
        value: { profileId: event.profileId, result: { id: event.tabId } },
      });
      await Promise.race([this.snapshotEntered.promise, this.run.result.catch(() => undefined)]);
      return this.observe().phase === "OpenTab" ? "accepted" : "refused";
    }

    if (event.type === "readSearchTab") {
      if (
        current.phase !== "OpenTab" ||
        current.route.tag !== "Browser" ||
        current.route.target !== event.targetId ||
        current.route.profile !== event.profileId ||
        current.tabId !== event.tabId ||
        !event.complete ||
        event.resultCount < 0 ||
        !this.snapshotGate
      ) {
        return "refused";
      }
      const elements = Array.from({ length: event.resultCount }, (_, i) => ({
        href: `https://www.google.com/url?q=${encodeURIComponent(`https://result-${i}.example/item`)}`,
        heading: `Result ${i}`,
      }));
      const searchUrl = new URL("https://www.google.com/search");
      searchUrl.searchParams.set("q", this.currentQuery);
      this.snapshotGate.resolve({
        targetId: event.targetId,
        value: {
          profileId: event.profileId,
          result: {
            id: event.tabId,
            frames: [
              {
                complete: true,
                frameId: 0,
                url: searchUrl.href,
                title: `${this.currentQuery} - Google Search`,
                text: "Search results",
                readyState: "complete",
                elements,
              },
            ],
          },
        },
      });
      return this.settleOutcome();
    }

    if (event.type === "readKeylessSearch") {
      if (current.phase !== "CallingApi" || event.resultCount < 0 || !this.keylessGate) {
        return "refused";
      }
      const results = Array.from({ length: event.resultCount }, (_, i) => ({
        url: `https://keyless-${i}.example/item`,
        title: `Keyless ${i}`,
        text: `Snippet ${i}`,
      }));
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify({ search_id: "s1", results }) }],
        },
      });
      this.keylessGate.resolve(
        new Response(payload, { status: 200, headers: { "content-type": "application/json" } }),
      );
      return this.settleOutcome();
    }

    if (event.type === "failSearch") {
      if (!this.run) return "refused";
      if (current.phase === "Opening" && this.openGate) {
        this.openGate.reject(new Error("open failed"));
      } else if (current.phase === "OpenTab" && this.snapshotGate) {
        this.snapshotGate.reject(new Error("snapshot failed"));
      } else if (current.phase === "CallingApi" && this.keylessGate) {
        this.keylessGate.reject(new Error("keyless failed"));
      } else {
        return "refused";
      }
      await this.run.result.catch(() => undefined);
      return this.observe().phase === "SearchFailed" ? "accepted" : "refused";
    }

    return "refused";
  }

  private buildRuntime(selection: BrowserSelection, targetReady: boolean): IAgentRuntime {
    const cached = selectionToCache(selection);
    const targetId = selection.tag === "Ready" ? selection.targetId : "";
    const profileId = selection.tag === "Ready" ? selection.profileId : "";
    const browserService = {
      resolveTarget: () =>
        Promise.resolve(
          selection.tag === "Ready"
            ? {
                id: targetId,
                getProfileId: () => profileId,
                supports: () => targetReady,
              }
            : null,
        ),
      execute: (cmd: { subaction: string }) => {
        if (cmd.subaction === "open") {
          this.openEntered?.resolve(undefined);
          return this.openGate!.promise;
        }
        this.snapshotEntered?.resolve(undefined);
        return this.snapshotGate!.promise;
      },
    };
    return {
      getCache: () => Promise.resolve(cached),
      getSetting: () => null,
      getService: (name: string) => (name === "browser" ? browserService : null),
    } as unknown as IAgentRuntime;
  }
}

const harnesses = new Map<string, WebSearchHarness>();

function harness(key: string): WebSearchHarness {
  let found = harnesses.get(key);
  if (!found) {
    found = new WebSearchHarness();
    harnesses.set(key, found);
  }
  return found;
}

export const driver: Driver = {
  reset() {
    for (const h of harnesses.values()) h.cleanup();
    harnesses.clear();
  },
  dispatch(key: string, event: Event) {
    return harness(key).dispatch(event);
  },
  observe(key: string) {
    return harness(key).observe();
  },
};

export const options = { keys: ["a", "b"] };
