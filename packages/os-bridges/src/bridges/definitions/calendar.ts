// spec/os/android/calendar.md, "Story: Read my calendar and open Android's editor"; spec/os/android/calendar.md, "Story: Change exactly the event I reviewed"; spec/os/android/calendar.md, "Story: Delete the event, one occurrence or the whole series as I chose"
import type { HandoffOutcome, WriteGate, WriteOutcome } from "../../../gen/os__android__bridge.ts";
import type { CalendarEdit, LiveException, ProviderChange, SelectedRow, SeriesSync } from "../../../gen/os__android__calendar.ts";
import type { DeletionClock, DeletionDeadline } from "../../../gen/os__android__deletionWindow.ts";

export interface AndroidCalendarExpected {
  title: string;
  body: string;
  location: string;
  begin: number;
  end: number;
}

export interface AndroidCalendarRow {
  id: string;
  name?: string;
  account?: string;
  writable: boolean;
  local: boolean;
}

export interface AndroidCalendarEvent {
  id: string;
  calendarId: string;
  title?: string;
  body?: string;
  location?: string;
  begin: number;
  end: number;
  allDay: boolean;
  recurring: boolean;
  creationId?: string;
}

export interface AndroidCalendarSelection {
  id: string;
  calendarId: string;
  expected: AndroidCalendarExpected;
}

export interface AndroidCalendarEditorFields {
  title: string;
  body?: string;
  location?: string;
  begin: number;
  end: number;
}

export type AndroidCalendarSave = AndroidCalendarEditorFields & {
  id: string;
  calendarId: string;
  expected: AndroidCalendarExpected & { revision: string };
};

export interface AndroidCalendarHandoffEvent {
  title: string;
  body?: string;
  location?: string;
  begin: number;
  end: number;
  allDay: boolean;
  timeZone?: string;
  rrule?: string;
  attendees?: string[];
  alerts?: number[];
}

export type AndroidCalendarDeletionScope = "event" | "occurrence" | "series";

export type AndroidCalendarRecurrence = "one-off" | "rule" | "date-list";

export interface AndroidCalendarScopeEvidence {
  selectedRow: SelectedRow;
  sync: SeriesSync;
  sourceCurrent: boolean;
  bounded: boolean;
  otherExceptions: boolean;
  liveException: LiveException;
  instances: number;
  begin: number;
  finish: number;
  exceptionOriginal: number;
}

export interface AndroidCalendarDeletionTarget {
  id: string;
  calendarId: string;
  revision: string;
  sourceRevision: string;
  change: Exclude<ProviderChange, "UpdateFields">;
  originalStart: number;
}

export interface AndroidCalendarReadback {
  parentAfter: "ParentGone" | "ParentLive";
  fieldsMatch: boolean;
  exclusionExact: boolean;
  cancelledAtStart: number;
  instanceRemains: boolean;
}

export type AndroidCalendarAccess = { status: "granted" | "denied" };

export type AndroidCalendarPermissionState = "granted" | "denied" | "prompt" | "prompt-with-rationale";

export type AndroidCalendarList =
  | { status: "ready"; calendars: AndroidCalendarRow[]; events: AndroidCalendarEvent[]; truncated: boolean }
  | { status: "permission-required" };

export type AndroidCalendarInspection =
  | { status: "ready"; revision: string; sourceRevision: string }
  | { status: "permission-required" | "unavailable" | "conflict" | "external" };

export type AndroidCalendarSaveReply =
  | { status: "saved"; id: string; calendarId: string }
  | { status: "permission-required" | "conflict" };

export type AndroidCalendarDeletionInspection =
  | {
      status: "ready";
      recurrence: AndroidCalendarRecurrence;
      writable: boolean;
      revision: string;
      sourceRevision: string;
      evidence: AndroidCalendarScopeEvidence;
    }
  | { status: "permission-required" | "unavailable" | "conflict" };

export type AndroidCalendarDeletionReply =
  | { status: "committed"; readback: AndroidCalendarReadback }
  | { status: "permission-required" | "conflict" | "unknown" };

export type AndroidCalendarInsertHandoff =
  | { status: "opened"; alertsPrefilled: boolean }
  | { status: "unavailable" | "invalid" | "unknown" };

export type AndroidCalendarCreate = AndroidCalendarEditorFields & { calendarId: string; creationId: string; separateCreation: boolean };

export interface AndroidCalendarOptionsCreate {
  event: Omit<AndroidCalendarHandoffEvent, "attendees" | "alerts"> & { timeZone: string };
  calendarId: string;
  creationId: string;
  separateCreation: boolean;
}

export type AndroidCalendarCreateReply =
  | { status: "saved"; creationId?: string; eventId?: string; id?: string; calendarId?: string }
  | { status: "pending-creation" | "permission-required" | "read-only" | "failed" | "unknown" };

export interface AndroidCalendarCreation {
  creationId: string;
  status: string;
}

export type AndroidCalendarPendingCreations = { status: "ready"; creations: AndroidCalendarCreation[] } | { status: "permission-required" };

export type AndroidCalendarAgentSource = { status: "ready"; sourceId: string; sourceRevision: string } | { status: "permission-required" | "unavailable" };

export interface AndroidCalendarAgentRun {
  operation: unknown;
  operationId: string;
}

export type AndroidCalendarAgentReply =
  | { status: "applied"; result: unknown; feedComplete?: true }
  | { status: "queued"; result?: unknown }
  | { status: "cancelled" | "conflict" | "unknown" | "unavailable" | "busy" | "permission-required" };

export interface AndroidCalendarRangeRead {
  calendarIds: readonly string[];
  start: string;
  end: string;
  timeZone: string;
  maximumEvents: number;
}

export type AndroidCalendarRangeReply = { status: "ready"; events: unknown } | { status: "permission-required" };

export interface AndroidCalendarPlugin {
  checkPermissions(): Promise<{ calendar: AndroidCalendarPermissionState }>;
  requestAccess(): Promise<AndroidCalendarAccess>;
  list(input: { begin: number; end: number }): Promise<AndroidCalendarList>;
  open(input: { id: string; begin?: number; end?: number }): Promise<{ status: "opened" }>;
  insertHandoff(input: { event: AndroidCalendarHandoffEvent }): Promise<AndroidCalendarInsertHandoff>;
  inspect(input: AndroidCalendarSelection): Promise<AndroidCalendarInspection>;
  save(input: AndroidCalendarSave): Promise<AndroidCalendarSaveReply>;
  inspectDeletion(input: AndroidCalendarSelection & { scope?: AndroidCalendarDeletionScope }): Promise<AndroidCalendarDeletionInspection>;
  dispatchDeletion(input: AndroidCalendarDeletionTarget): Promise<AndroidCalendarDeletionReply>;
}

export interface AndroidCalendarCreations {
  save(input: AndroidCalendarCreate): Promise<AndroidCalendarCreateReply>;
  saveOptions(input: AndroidCalendarOptionsCreate): Promise<AndroidCalendarCreateReply>;
  pendingCreations(): Promise<AndroidCalendarPendingCreations>;
  acknowledgeCreation(input: { creationId: string; resolution?: "dismissed" }): Promise<{ status: "acknowledged" | "dismissed" | "permission-required" }>;
  prepareAgentSource(): Promise<AndroidCalendarAgentSource>;
  executeAgent(input: AndroidCalendarAgentRun): Promise<AndroidCalendarAgentReply>;
  cancelAgent(input: { operationId: string }): Promise<{ status: "cancelled" }>;
  requestWorkflowReadAccess(): Promise<{ status: "granted" | "denied" }>;
  workflowCalendars(): Promise<{ status: "ready"; calendars: unknown } | { status: "permission-required" }>;
  readWorkflowRange(input: AndroidCalendarRangeRead): Promise<AndroidCalendarRangeReply>;
}

export const ANDROID_CALENDAR_CREATION_METHODS = Object.keys({
  save: true,
  saveOptions: true,
  pendingCreations: true,
  acknowledgeCreation: true,
  prepareAgentSource: true,
  executeAgent: true,
  cancelAgent: true,
  requestWorkflowReadAccess: true,
  workflowCalendars: true,
  readWorkflowRange: true,
} satisfies Record<keyof AndroidCalendarCreations, true>) as ReadonlyArray<keyof AndroidCalendarCreations>;

export const ANDROID_CALENDAR_METHODS = Object.keys({
  checkPermissions: true,
  requestAccess: true,
  list: true,
  open: true,
  insertHandoff: true,
  inspect: true,
  save: true,
  inspectDeletion: true,
  dispatchDeletion: true,
} satisfies Record<keyof AndroidCalendarPlugin, true>) as ReadonlyArray<keyof AndroidCalendarPlugin>;

export type CalendarTicket = number & { readonly __brand: "CalendarTicket" };

export interface CalendarRange {
  begin: number;
  end: number;
}

export interface CalendarPick {
  event: AndroidCalendarEvent;
  calendar: AndroidCalendarRow;
}

export type CalendarInspectionResult =
  | { kind: "ready"; ticket: CalendarTicket; change: ProviderChange }
  | { kind: "editor" }
  | { kind: "conflict" };

export type CalendarFieldsProblem = "empty-title" | "title-too-long" | "body-too-long" | "location-too-long" | "invalid-range";

export interface CalendarHandoffReport {
  outcome: HandoffOutcome;
  reply: AndroidCalendarInsertHandoff;
}

export interface CalendarReview {
  state(): Promise<CalendarEdit>;
  openEditor(): Promise<HandoffOutcome>;
  inspectUpdate(): Promise<CalendarInspectionResult>;
  save(ticket: CalendarTicket, fields: AndroidCalendarEditorFields): Promise<WriteOutcome>;
  inspectDeletion(scope?: AndroidCalendarDeletionScope): Promise<CalendarInspectionResult>;
  stageDeletion(ticket: CalendarTicket): Promise<DeletionDeadline>;
  undoDeletion(): Promise<void>;
  dispatchDeletion(): Promise<WriteOutcome>;
  pause(): Promise<void>;
  refresh(): Promise<WriteGate>;
}

export interface CalendarClient {
  requestAccess(): Promise<AndroidCalendarAccess>;
  list(range: CalendarRange): Promise<AndroidCalendarList>;
  insertHandoff(event: AndroidCalendarHandoffEvent): Promise<CalendarHandoffReport>;
  review(pick: CalendarPick): CalendarReview;
}

export interface CalendarClientOptions {
  clock?: () => DeletionClock;
  plugin?: AndroidCalendarPlugin;
  name?: string;
}
