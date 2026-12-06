export function renderProtectionAdvisory(state: unknown): void;

export interface ProtectionAdvisoryOptions {
  referenceDomains?: readonly string[];
  copy?: Readonly<Record<string, string>>;
  warningPage?: string;
  unscanned?: boolean;
  unscannedWhileLoading?: boolean;
}

export interface ProtectionAdvisory {
  refreshAll(
    except?: number,
  ): Promise<{ updated: number; unavailable: number }>;
  setOwner(
    value: string | null,
  ): Promise<{ updated: number; unavailable: number }>;
}

export function createProtectionAdvisory(
  api: unknown,
  options?: ProtectionAdvisoryOptions,
): ProtectionAdvisory;
