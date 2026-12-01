// spec/clock/index.md, "Story: Hear and prioritize ringing alerts"
import type { PluginListenerHandle } from "@capacitor/core";

export type ClockAlertKind = "alarm" | "timer";

interface ClockAlertFields {
  readonly id: number;
  readonly remoteId: string;
  readonly at: number;
  readonly ringing: boolean;
  readonly title: string;
  readonly vibrate: boolean;
}

export type ClockAlert = ClockAlertFields & (
  | { readonly kind: "timer" }
  | { readonly kind: "alarm"; readonly snoozed: boolean; readonly hour: number; readonly minute: number; readonly daysMask: number; readonly zone: string }
);

export interface ClockAlertRecord {
  readonly kind: ClockAlertKind;
  readonly remoteId: string;
}

export interface ClockAlertsProjection {
  readonly alerts: readonly ClockAlert[];
  readonly known: readonly ClockAlertRecord[];
  readonly ready: boolean;
}

export interface ClockAlertsDelivery {
  readonly notificationsEnabled: boolean;
  readonly exact: boolean;
}

export interface ClockAlertTap extends ClockAlertRecord {
  readonly token: string;
}

export type ClockAlertsAccess = "notifications" | "exact";

export interface ClockAlertsPlugin {
  reconcile(input: ClockAlertsProjection): Promise<unknown>;
  pendingTap(): Promise<unknown>;
  consumeTap(input: { token: string }): Promise<void>;
  checkPermissions(): Promise<unknown>;
  requestPermissions(input: { permissions: readonly string[] }): Promise<unknown>;
  openNotificationSettings(): Promise<void>;
  openExactAlarmSettings(): Promise<void>;
  addListener(event: "clockAlertOpen", listener: () => void): Promise<PluginListenerHandle>;
}

export interface ClockAlertsClient {
  reconcile(input: ClockAlertsProjection): Promise<ClockAlertsDelivery>;
  pendingTap(): Promise<ClockAlertTap | null>;
  consumeTap(token: string): Promise<void>;
  openAccess(access: ClockAlertsAccess): Promise<void>;
  onOpen(listener: () => void): Promise<PluginListenerHandle>;
}
