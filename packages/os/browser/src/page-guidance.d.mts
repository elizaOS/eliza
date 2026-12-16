export interface PageGuidanceHost {
  readonly embeddedRoot?: boolean;
}

export function pageGuidance(request: unknown, host?: PageGuidanceHost): unknown;

export interface WalkthroughGuidanceHudRequest {
  readonly kind: "show" | "hide";
  readonly assistantName?: string;
  readonly goalSummary?: string;
  readonly stepIndex?: number;
  readonly maxSteps?: number;
  readonly narration?: string;
  readonly actionTag?: string;
  readonly statusBadge?: string;
  readonly darkPatternBadge?: string;
  readonly tone?: "active" | "handoff" | "approval" | "warning" | "success" | "blocked";
  readonly position?: "bottom" | "top";
  readonly showHud?: boolean;
  readonly showHighlightRing?: boolean;
  readonly targetNodeId?: string | null;
  readonly targetSelector?: string | null;
  readonly scrollIntoView?: boolean;
  readonly ripple?: boolean;
}

export function walkthroughGuidanceHud(
  request: WalkthroughGuidanceHudRequest | unknown,
  host?: PageGuidanceHost,
): {
  readonly visible: boolean;
  readonly highlighted?: boolean;
  readonly position?: "bottom" | "top";
};
