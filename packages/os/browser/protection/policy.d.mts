import type { ReputationFeed } from "./reputation.d.mts";

export const REPUTATION_FEEDS: readonly ReputationFeed[];
export const PHISHING_FEED: string;
export const PHISHING_COMMIT_FEED: string;

export function parseThreatDomains(text: string, minimum?: number): Set<string>;
export function readFeedBody(response: Response, maximum?: number): Promise<string>;
export function downloadThreatFeed(
  feed: ReputationFeed,
  options?: {
    fetchImpl?: typeof fetch;
    now?: () => number;
    minEntries?: number;
    userAgent?: string;
  },
): Promise<{ body: string; domains: Set<string>; publishedAt: number; downloadedAt: number }>;
