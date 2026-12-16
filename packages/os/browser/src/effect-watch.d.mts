export const NETWORK_WATCH_UNSEEN: readonly string[];
export const WATCHED_EFFECTS: readonly string[];
export const CROSS_SITE_WINDOW_MS: number;

export function sameSite(host: unknown, pageHost: unknown): boolean;

export function violates(
  request: { url: string; method: string; type: string },
  pageOrigin: string,
  subaction?: string,
  sinceEffect?: number,
): boolean;

export interface NetworkWatch {
  arm(
    tabId: number,
    binding: {
      origin: string;
      guidanceScope: unknown;
      expiresAt: number;
      commitGrant?: {
        requestTarget?: { url?: string; path?: string; method?: string };
      } | null;
    },
    subaction?: string,
  ): () => void;
  close(tabId: number, at?: number, options?: { host?: boolean }): () => void;
  forget(tabId: number): void;
  observe(
    tabId: number,
    request: {
      url: string;
      method: string;
      type: string;
      at: number;
      requestId?: string;
    },
  ): void;
  tabsOn(origin: string): number[];
  report(
    tabId: number,
    guidanceScope: unknown,
    handoff: unknown,
    previousHandoff?: unknown,
  ): void;
  read(tabId: number, guidanceScope: unknown, handoff?: unknown): string | null;
}

export function createNetworkWatch(options?: {
  now?: () => number;
}): NetworkWatch;

export function applyEffectWatch(
  effects: NetworkWatch | null | undefined,
  command: Record<string, unknown>,
  result: Record<string, unknown> | null | undefined,
): void;

export function createEffectWatch(api: unknown): NetworkWatch;
