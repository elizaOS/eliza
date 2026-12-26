export const NATIVE_LIVENESS_ALARM: string;

export function resolveStoredProfileId(
  stored: unknown,
  generate?: () => string,
): string;

export interface NativeConnectionState {
  port: unknown;
  ready: boolean;
  closed: boolean;
  profileId: string;
  pendingNonce: string | null;
  deadline: number;
  timer: unknown;
  sender: unknown;
}

export interface NativeConnectionOptions {
  browser: unknown;
  nativeHost: string;
  hello: () => Promise<{ profileId: string; [key: string]: unknown }>;
  onCommand: (
    message: unknown,
    sender: unknown,
    isCurrent: () => boolean,
  ) => unknown;
  onDisconnect?: () => unknown;
  beforeConnect?: () => Promise<void>;
  report: (error: unknown) => unknown;
  now?: () => number;
  nonce?: () => string;
  setTimer?: (callback: () => void, milliseconds: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

export class NativeConnection {
  current: NativeConnectionState | null;
  connecting: boolean;
  stopped: boolean;
  constructor(options: NativeConnectionOptions);
  diagnose(error: unknown): void;
  ensureAlarm(): Promise<void>;
  start(): Promise<void>;
  check(): Promise<void>;
  arm(state: NativeConnectionState, milliseconds: number): void;
  acknowledged(state: NativeConnectionState): void;
  post(state: NativeConnectionState, frame: unknown): void;
  close(state: NativeConnectionState, error: unknown): void;
  connect(): Promise<void>;
  notify(message: unknown): Promise<void>;
  stop(): void;
}
