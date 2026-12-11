export interface ManualActivityRecord {
  events: Array<{
    eventId: string;
    kind: string;
    documentId: string;
    origin: string;
    epoch: number;
    observedAt: number;
    credential?: boolean;
  }>;
  overflow: boolean;
}

export interface ManualActivityStore {
  record(
    message: unknown,
    sender: unknown,
  ): Promise<{ recorded: boolean; overflow?: boolean }>;
  read(binding: unknown): Promise<ManualActivityRecord>;
}

export function createManualActivity(
  api: unknown,
  getBinding: (tabId: string) => unknown,
  settled?: (tabId: string) => Promise<void>,
): ManualActivityStore;

export function installManualActivity(
  bindingRevision: string | number,
  expiresAt: number,
): {
  installed: boolean;
  captureGap: boolean;
  refused: string[];
  unconfirmed: string[];
};
