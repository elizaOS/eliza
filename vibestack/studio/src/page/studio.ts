// What the page holds: the working copy of every spec and what the server last said. Every edit to a spec is an
// outline event (spec/outline.md), applied only if `enabled` allows it; every action on the project is offered only if
// the session allows it (spec/index.md). The components (./App.tsx) draw this and call its actions.
import { useRef, useSyncExternalStore } from "react";
import { enabled as allowed, type Event as SessionEvent, type Session } from "../../gen/index.ts";
import { enabled, step, type Event as Edit, type Outline, type Rule, type Story } from "../../gen/outline.ts";
import { bodyOf, itemsOf, nodeId, nodesOfOutline, specOrder, textBody, textOf, type Item } from "../markdown.ts";
import type { Result } from "../../../pipeline.ts";
import type { DeviceView } from "../device.ts";
import type { Snapshot, SpecView } from "../project.ts";
import type { SimResult, SpecModelGraph } from "../graph.ts";
import type { ComponentIndex } from "../../../stories/emit.ts";
import { markComponentsUnavailable, shouldFetchComponents } from "./projectView.ts";
import type {
  ParentToProtoMessage,
  PctPoint,
  ProtoMode,
  ProtoNoteMutationResult,
  ProtoNoteOp,
  ProtoPin,
  ProtoToParentMessage,
  PrototypeNote,
  PrototypeViewport,
  PrototypesSnapshot,
} from "../prototype-types.ts";

/** One spec as this page holds it: the outline being edited, and what it was when loaded (`base` is its hash on disk). */
// eslint-disable-next-line no-control-regex
export function studioStageText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function studioStageSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const studioStageValueIdFields = new Set(["stage", "view", "type", "kind", "source"])
const studioStageValueSourceFields = new Set([])
export function studioStageValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (studioStageValueIdFields.has(field)) return studioStageText(value)
    if (studioStageValueSourceFields.has(field)) return studioStageSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(studioStageValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = studioStageText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (studioStageValueIdFields.has(field) || studioStageValueSourceFields.has(field)) ? field : clean
      const cleaned = studioStageValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function studioStageName(value: unknown): string {
  return typeof value === "string" ? studioStageText(value) : ""
}

export interface Working { file: string; base: string | null; orig: string | null; was: Outline; outline: Outline; deleted: boolean }
/** A story or rule on the page: `<file>#<number>`, or `<file>#head` for the title. */
export const ui = (file: string, id: number | "head") => `${file}#${id}`;
export const STUDIO_VIEWS = ["specs", "states", "components", "split", "prototypes"] as const;
export type StudioView = (typeof STUDIO_VIEWS)[number];

export interface ProtoPickDraft {
  readonly file: string;
  readonly xy: PctPoint;
  readonly sel?: string;
  readonly txt?: string;
  readonly at?: PctPoint;
  readonly vp?: PrototypeViewport;
}

const startupParams = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
const startupProto = startupParams.get("proto") || undefined;
const startupView = (): StudioView => {
  const raw = startupParams.get("view");
  if (raw && (STUDIO_VIEWS as readonly string[]).includes(studioStageText(raw))) return studioStageText(raw) as StudioView;
  return startupProto ? "prototypes" : "specs";
};

export interface EditableItem extends Item { key: number }
let nextItemKey = 0;
export const makeEditableItem = (quint: boolean, text: string): EditableItem => ({ quint, text, key: ++nextItemKey });

export function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(value)
    : value.replace(/["\\]/g, "\\$&");
}

export const S = {
  projects: [] as { id: string; name: string }[],
  project: startupParams.get("project") ?? "",
  snap: undefined as Snapshot | undefined,
  /** The server stopped answering; the page says so until it answers again. */
  offline: false,
  specs: [] as Working[],
  sel: "",
  /** Which stories and rules are open, or being edited. */
  open: new Set<string>(),
  /** Rules whose Quint/body the user explicitly collapsed while in Quint density mode. */
  collapsedRules: new Set<string>(),
  editing: new Set<string>(),
  /** The prose and Quint blocks of each rule being edited, while it is edited. */
  items: new Map<string, EditableItem[]>(),
  history: [] as Working[][],
  conflicts: [] as string[],
  /** Specs a publish found changed on disk: to be overwritten, or not, by choice. */
  overwrite: [] as string[],
  publishing: false,
  /** The project's components (./Components.tsx), if it has a catalog, and which view the page shows. */
  components: undefined as ComponentIndex | undefined,
  prototypes: undefined as PrototypesSnapshot | undefined,
  selectedProto: startupProto,
  protoFrameFile: startupProto,
  protoReloadNonce: 0,
  protoMode: "interact" as ProtoMode,
  protoViewport: "desktop" as "desktop" | "mobile",
  activeProtoNoteId: undefined as string | undefined,
  protoNotesOpen: true,
  protoPick: undefined as ProtoPickDraft | undefined,
  view: startupView(),
  density: "quint" as "prose" | "quint",
  railCollapsed: false,
  drawer: false,
  /** Where a phone, simulator or emulator opens the app, as the server last found it while the drawer was open. */
  device: undefined as DeviceView | undefined,
  cmdOpen: false,
  reviewOpen: false,
  theme: "system" as "system" | "dark" | "light",
  peekComponent: undefined as string | undefined,
  focusNode: undefined as string | undefined,
  focusEdge: undefined as string | undefined,
  selectedComponentId: undefined as string | undefined,
  draftGraphs: new Map<string, SpecModelGraph>(),
  toast: undefined as { text: string; action?: { label: string; run: () => void } } | undefined,
};

// --- redrawing -------------------------------------------------------------------------------------------------

let version = 0;
let structureVer = 0;
const listeners = new Set<() => void>();
/** Current render revision of the studio store, incremented on each `redraw()`. */
export const studioVersion = () => version;
/** Structural revision of specs & stories (add/remove/move/retitle/merge/undo), excluding rule-body typing and job ticks. */
export const structureVersion = () => structureVer;
/** What is being dragged, for drop targets across Spec and Rail. */
export interface DragItem { uid: string; kind: "story" | "rule" }
export let dragging: DragItem | null = null;
export function setDragging(next: DragItem | null) { dragging = next; }
let lastReportedDirty: boolean | undefined;
function syncDirtyState() {
  if (!S.snap || S.publishing || S.offline) return;
  const dirty = dirtySpecs().length > 0;
  if (dirty === lastReportedDirty) return;
  lastReportedDirty = dirty;
  api("dirty", { unpublished: dirty }).then((res) => {
    if (S.snap && res?.session) S.snap.session = res.session;
  }).catch(() => {
    if (lastReportedDirty === dirty) lastReportedDirty = undefined;
  });
}

/** Redraw every component that reads the page's state. */
export const redraw = () => { version++; syncDirtyState(); syncProtoBridge(); listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
/** The page's state, redrawn whenever it changes. */
export const useStudio = () => {
  useSyncExternalStore(subscribe, () => version);
  return S;
};
/** Subscribe to a derived slice of `S`, re-rendering only when `equals(prev, next)` is false. */
export function useStudioSelector<T>(selector: () => T, equals: (a: T, b: T) => boolean = Object.is): T {
  const ref = useRef<{ has: boolean; value: T }>({ has: false, value: undefined as T });
  return useSyncExternalStore(subscribe, () => {
    const next = selector();
    if (ref.current.has && equals(ref.current.value, next)) return ref.current.value;
    ref.current = { has: true, value: next };
    return next;
  });
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string, action?: { label: string; run: () => void }) {
  S.toast = { text, action };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { S.toast = undefined; redraw(); }, action ? 6000 : 2600);
  redraw();
}

// --- view, theme and navigation helpers ------------------------------------------------------------------------

export function setView(v: StudioView) {
  if ((v === "components" || v === "split") && !S.components) return;
  S.view = v;
  if (v === "prototypes" && S.selectedProto) S.protoFrameFile = S.selectedProto;
  if (v !== "specs") S.peekComponent = undefined;
  redraw();
}

export function setDensity(density: "prose" | "quint") {
  S.density = density;
  S.collapsedRules.clear();
  redraw();
}

export function toggleRail() {
  S.railCollapsed = !S.railCollapsed;
  redraw();
}

export function ruleBodyVisible(id: string): boolean {
  return S.density === "quint" ? !S.collapsedRules.has(id) : S.open.has(id);
}

export function toggleRuleBody(id: string) {
  if (S.density === "quint") {
    if (!S.collapsedRules.delete(id)) S.collapsedRules.add(id);
  } else {
    if (!S.open.delete(id)) S.open.add(id);
  }
  redraw();
}

export function setAllStoriesOpen(spec: Working, open: boolean) {
  for (const story of spec.outline.stories) {
    const id = ui(spec.file, story.id);
    if (open) S.open.add(id);
    else S.open.delete(id);
  }
  redraw();
}

export function setDrawer(open: boolean) {
  S.drawer = open;
  if (open) { findDevice(); return; }
  S.device = undefined;
  redraw();
}

let deviceAsked = 0;

/** Ask the server where a device opens the app now, showing nothing of an earlier answer and keeping only the latest one. */
export function findDevice() {
  const asked = ++deviceAsked;
  S.device = undefined;
  redraw();
  (api("device") as Promise<DeviceView>).then((device) => {
    if (asked !== deviceAsked) return;
    S.device = device;
    redraw();
  }, (e: Error) => {
    if (asked !== deviceAsked) return;
    toast(e.message);
  });
}

export function setCmdOpen(open: boolean) {
  S.cmdOpen = open;
  redraw();
}

export function setReviewOpen(open: boolean) {
  S.reviewOpen = open;
  redraw();
}

export function openStateFocus(file: string, opts?: { node?: string; edge?: string }) {
  S.sel = file;
  S.view = "states";
  S.focusNode = opts?.node;
  S.focusEdge = opts?.edge;
  S.peekComponent = undefined;
  redraw();
}

export function openComponent(idOrName?: string) {
  if (!S.components) return;
  if (idOrName) {
    const match = S.components.components.find((c) => c.id === idOrName || c.name === idOrName);
    S.selectedComponentId = match?.id ?? idOrName;
  }
  S.view = "components";
  S.peekComponent = undefined;
  redraw();
}

export function prototypeUrl(slot: number, token: string, file: string, filesStamp: string): string {
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  return `/prototypes/${encodeURIComponent(token)}/${slot}/${encoded}?h=${encodeURIComponent(filesStamp)}`;
}

let protoFrame: HTMLIFrameElement | null = null;
let protoToken: string | undefined;
let protoReady = false;
let lastProtoSyncKey = "";
let pendingProtoFocus: PrototypeNote | undefined;
let protoReqSeq = 0;

function isPctPoint(value: unknown): value is PctPoint {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === "number"
    && Number.isFinite(value[0])
    && typeof value[1] === "number"
    && Number.isFinite(value[1]);
}

function parseProtoMessage(data: unknown): ProtoToParentMessage | undefined {
  if (!data || typeof data !== "object") return undefined;
  const raw = data as Record<string, unknown>;
  if (raw.type === "vs-proto:ready" && typeof raw.file === "string" && typeof raw.title === "string") {
    return { type: "vs-proto:ready", file: raw.file, title: raw.title };
  }
  if (raw.type === "vs-proto:pick" && typeof raw.token === "string" && typeof raw.file === "string" && isPctPoint(raw.xy)) {
    return {
      type: "vs-proto:pick",
      token: raw.token,
      file: raw.file,
      xy: raw.xy,
      ...(typeof raw.sel === "string" ? { sel: raw.sel } : {}),
      ...(typeof raw.txt === "string" ? { txt: raw.txt } : {}),
      ...(isPctPoint(raw.at) ? { at: raw.at } : {}),
    };
  }
  if (raw.type === "vs-proto:selectPin" && typeof raw.token === "string" && typeof raw.id === "string") {
    return { type: "vs-proto:selectPin", token: raw.token, id: raw.id };
  }
  return undefined;
}

function currentProtoPins(file: string): ProtoPin[] {
  const notes = S.prototypes?.notes ?? [];
  const pins: ProtoPin[] = [];
  for (const n of notes) {
    if (n.file !== file) continue;
    pins.push({
      id: n.id,
      num: pins.length + 1,
      xy: n.xy,
      ...(n.sel ? { sel: n.sel } : {}),
      ...(n.at ? { at: n.at } : {}),
      active: S.activeProtoNoteId === n.id,
    });
  }
  return pins;
}

function postToProto(msg: ParentToProtoMessage) {
  const win = protoFrame?.contentWindow;
  if (!win) return;
  win.postMessage(msg, "*");
}

function syncProtoBridge() {
  if (S.view !== "prototypes" || !protoReady || !protoToken || !protoFrame?.contentWindow) return;
  const file = S.selectedProto ?? S.prototypes?.files[0]?.file;
  if (!file) return;
  const msg: ParentToProtoMessage = {
    type: "vs-proto:sync",
    token: protoToken,
    mode: S.protoMode,
    pins: currentProtoPins(file),
    theme: isDarkTheme() ? "dark" : "light",
  };
  const key = JSON.stringify(msg);
  if (key === lastProtoSyncKey) return;
  lastProtoSyncKey = key;
  postToProto(msg);
}

function sendProtoFocus(note: PrototypeNote) {
  if (!protoReady || !protoToken) return;
  postToProto({
    type: "vs-proto:focus",
    token: protoToken,
    id: note.id,
    ...(note.sel ? { sel: note.sel } : {}),
    xy: note.xy,
  });
}

export function attachProtoFrame(el: HTMLIFrameElement | null) {
  if (!el) return;
  protoFrame = el;
  protoReady = false;
  protoToken = undefined;
  lastProtoSyncKey = "";
  const onMessage = (ev: MessageEvent) => {
    const win = protoFrame?.contentWindow;
    if (!win || ev.source !== win || ev.origin !== "null") return;
    const msg = parseProtoMessage(ev.data);
    if (!msg) return;
    if (msg.type === "vs-proto:ready") {
      protoToken = crypto.randomUUID();
      protoReady = true;
      lastProtoSyncKey = "";
      if (S.prototypes?.files.some((f) => f.file === msg.file) && S.selectedProto !== msg.file) {
        S.selectedProto = msg.file;
        if (S.protoPick && S.protoPick.file !== msg.file) S.protoPick = undefined;
      }
      redraw();
      const activeFile = S.selectedProto ?? msg.file;
      if (pendingProtoFocus && pendingProtoFocus.file === activeFile) {
        const note = pendingProtoFocus;
        pendingProtoFocus = undefined;
        sendProtoFocus(note);
      }
      return;
    }
    if (!protoToken || msg.token !== protoToken) return;
    if (msg.type === "vs-proto:pick") {
      const targetFile = S.prototypes?.files.some((f) => f.file === msg.file) ? msg.file : S.selectedProto;
      if (!targetFile) return;
      S.protoPick = {
        file: targetFile,
        xy: msg.xy,
        ...(msg.sel ? { sel: msg.sel } : {}),
        ...(msg.txt ? { txt: msg.txt } : {}),
        ...(msg.at ? { at: msg.at } : {}),
        ...(S.protoViewport === "mobile" ? { vp: "m" as const } : {}),
      };
      S.protoNotesOpen = true;
      redraw();
      return;
    }
    if (msg.type === "vs-proto:selectPin") {
      S.activeProtoNoteId = msg.id;
      S.protoNotesOpen = true;
      redraw();
    }
  };
  window.addEventListener("message", onMessage);
  return () => {
    window.removeEventListener("message", onMessage);
    if (protoFrame === el) {
      protoFrame = null;
      protoReady = false;
      protoToken = undefined;
      lastProtoSyncKey = "";
      if (S.selectedProto) S.protoFrameFile = S.selectedProto;
    }
  };
}

export function openPrototype(file?: string, noteId?: string) {
  const wasPrototypes = S.view === "prototypes";
  const target = file ?? S.selectedProto ?? S.prototypes?.files[0]?.file;
  const switching = Boolean(target && target !== S.selectedProto);
  if (target) {
    S.selectedProto = target;
    if (!wasPrototypes || switching || !S.protoFrameFile) {
      S.protoFrameFile = target;
      if (switching) S.protoReloadNonce++;
    }
    if (S.protoPick && S.protoPick.file !== target) S.protoPick = undefined;
  }
  const note = noteId ? S.prototypes?.notes.find((n) => n.id === noteId) : undefined;
  if (noteId !== undefined) {
    S.activeProtoNoteId = noteId;
    S.protoNotesOpen = true;
  }
  S.view = "prototypes";
  S.peekComponent = undefined;
  if (note) {
    if (wasPrototypes && !switching && protoReady) {
      pendingProtoFocus = undefined;
      redraw();
      sendProtoFocus(note);
      return;
    }
    pendingProtoFocus = note;
  }
  redraw();
}

export function focusProtoNote(note: PrototypeNote) {
  openPrototype(note.file, note.id);
}

export function setProtoMode(mode: ProtoMode) {
  if (S.protoMode === mode) return;
  S.protoMode = mode;
  redraw();
}

export function toggleProtoMode() {
  S.protoMode = S.protoMode === "comment" ? "interact" : "comment";
  redraw();
}

export function setProtoViewport(viewport: "desktop" | "mobile") {
  if (S.protoViewport === viewport) return;
  S.protoViewport = viewport;
  redraw();
}

export function setProtoNotesOpen(open: boolean) {
  if (S.protoNotesOpen === open) return;
  S.protoNotesOpen = open;
  redraw();
}

export function startProtoPageNote(file: string) {
  S.protoPick = {
    file,
    xy: [50, 8],
    ...(S.protoViewport === "mobile" ? { vp: "m" as const } : {}),
  };
  S.protoNotesOpen = true;
  redraw();
}

export function clearProtoPick() {
  if (!S.protoPick) return;
  S.protoPick = undefined;
  redraw();
}

export function reloadPrototype() {
  const active = S.selectedProto ?? S.prototypes?.files[0]?.file;
  if (!active) return;
  S.protoFrameFile = active;
  S.protoReloadNonce++;
  redraw();
}

function applyPrototypesSnapshot(snap: PrototypesSnapshot) {
  const prev = S.prototypes;
  const filesChanged = prev?.filesStamp !== snap.filesStamp || prev?.slot !== snap.slot;
  S.prototypes = snap;
  if (!S.selectedProto || !snap.files.some((f) => f.file === S.selectedProto)) {
    S.selectedProto = snap.files[0]?.file;
    S.protoFrameFile = S.selectedProto;
    S.protoPick = undefined;
  } else if (filesChanged || !S.protoFrameFile) {
    S.protoFrameFile = S.selectedProto;
  }
  if (S.activeProtoNoteId && !snap.notes.some((n) => n.id === S.activeProtoNoteId)) {
    S.activeProtoNoteId = undefined;
  }
  redraw();
}

export async function refreshPrototypes(): Promise<PrototypesSnapshot | undefined> {
  const seq = ++protoReqSeq;
  const snap = await api("prototypes") as PrototypesSnapshot;
  if (seq !== protoReqSeq) return undefined;
  applyPrototypesSnapshot(snap);
  return snap;
}

export async function mutatePrototypeNote(op: ProtoNoteOp): Promise<ProtoNoteMutationResult | undefined> {
  const deletedNote = op.op === "delete" ? S.prototypes?.notes.find((n) => n.id === op.id) : undefined;
  try {
    const res = await api("prototypes/notes", op) as ProtoNoteMutationResult;
    protoReqSeq++;
    if (op.op === "add" && res.id) {
      S.activeProtoNoteId = res.id;
      S.protoNotesOpen = true;
    }
    applyPrototypesSnapshot(res.snapshot);
    if (op.op === "delete" && deletedNote) {
      let undone = false;
      toast("Note resolved", {
        label: "Undo",
        run: () => {
          if (undone) return;
          undone = true;
          clearTimeout(toastTimer);
          S.toast = undefined;
          redraw();
          void mutatePrototypeNote({
            op: "add",
            file: deletedNote.file,
            xy: deletedNote.xy,
            ...(deletedNote.sel ? { sel: deletedNote.sel } : {}),
            ...(deletedNote.txt ? { txt: deletedNote.txt } : {}),
            ...(deletedNote.at ? { at: deletedNote.at } : {}),
            ...(deletedNote.vp ? { vp: deletedNote.vp } : {}),
            note: deletedNote.note,
          });
        },
      });
    }
    return res;
  } catch (e: unknown) {
    toast(e instanceof Error ? e.message : String(e));
    return undefined;
  }
}

export function peekComponent(name?: string) {
  S.peekComponent = !name || S.peekComponent === name ? undefined : name;
  redraw();
}

export function isDarkTheme(): boolean {
  return S.theme === "dark" || (S.theme === "system" && typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches);
}

export function toggleTheme() {
  S.theme = isDarkTheme() ? "light" : "dark";
  document.documentElement.classList.remove("light", "dark");
  document.documentElement.classList.add(S.theme);
  redraw();
}

/** Strip leading Markdown blockquote `> ` markers from a story narrative for clean inline editing. */
export function stripQuote(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  const lines = trimmed.split("\n");
  if (lines.every((l) => !l.trim() || /^\s*>/.test(l))) {
    return lines.map((l) => l.replace(/^\s*>\s?/, "")).join("\n").trim();
  }
  return trimmed;
}

/** Format a story narrative as a Markdown blockquote; empty text becomes a blank line. */
export function quoteBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "\n";
  const quoted = trimmed.split("\n").map((l) => (l.trim() ? (l.trimStart().startsWith(">") ? l.trimStart() : `> ${l}`) : ">")).join("\n");
  return `\n${quoted}\n\n`;
}

// --- the working copy ------------------------------------------------------------------------------------------

const working = (spec: SpecView): Working => ({ file: spec.file, base: spec.hash, orig: spec.text, was: spec.outline, outline: spec.outline, deleted: false });
/** `work()`, done again only when `key()` is another value. */
function once<T>(key: () => unknown, work: () => T): () => T {
  let at: unknown = once, value: T;
  return () => { const k = key(); if (k !== at) { at = k; value = work(); } return value; };
}
/** An outline's text, as it is and tidied, written once: every edit makes another outline (gen/outline.ts, `step`). */
const written = new WeakMap<Outline, { raw: string; tidy?: string }>();
/** The text a spec would be published as: as it was if nothing changed, tidied if something did. */
export const publishedText = (spec: Working) => {
  if (spec.deleted) return null;
  const text = written.get(spec.outline) ?? { raw: textOf(spec.outline) };
  written.set(spec.outline, text);
  return text.raw === spec.orig ? text.raw : (text.tidy ??= textOf(spec.outline, true));
};
export const isDirty = (spec: Working) => spec.deleted || spec.orig === null || publishedText(spec) !== spec.orig;
export const dirtySpecs = () => S.specs.filter(isDirty);
/** The session as this page sees it: the server's, and whether there is anything to publish. */
const session = (): Session => ({ ...S.snap!.session, unpublished: dirtySpecs().length > 0 });
export const can = (event: SessionEvent) => !!S.snap && allowed(session(), event);
export const current = () => S.specs.find((s) => s.file === S.sel);
export const specDir = () => S.snap?.specDir ?? "spec";
/** A spec's name in the rail: its path below specDir/, and its directory for an index. */
export const specLabel = (file: string) => {
  const prefix = `${specDir()}/`;
  const rel = file.startsWith(prefix) ? file.slice(prefix.length) : file;
  return rel.replace(/\.md$/, "").replace(/(^|\/)index$/, "") || "index";
};
/** `text` cut to at most `max` characters, the last an ellipsis, and never between the halves of a surrogate pair. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** The state-machine and story-link graph of one spec, preferring a live draft graph for dirty specs. */
export function graphOf(file: string): SpecModelGraph | undefined {
  const spec = S.specs.find((s) => s.file === file);
  return (spec && isDirty(spec) ? S.draftGraphs.get(file) : undefined) ?? S.snap?.graphs?.[file];
}

/** Whether a story or rule differs from what was loaded: new, edited, or somewhere else. */
export function storyChanged(spec: Working, s: Story, i: number) {
  const was = spec.was.stories.findIndex((x) => x.id === s.id);
  return was < 0 || was !== i || spec.was.stories[was].title !== s.title || spec.was.stories[was].body !== s.body;
}
export function ruleChanged(spec: Working, s: Story, r: Rule, j: number) {
  const home = spec.was.stories.find((x) => x.rules.some((y) => y.id === r.id));
  const was = home?.rules.findIndex((y) => y.id === r.id) ?? -1;
  return !home || home.id !== s.id || was !== j || home.rules[was].title !== r.title || home.rules[was].body !== r.body;
}
/** Whether `title` is non-empty and appears once among `titles` (spec/outline.md, "Every story and rule needs a heading, unique where it is"). */
export const soleHeading = (titles: string[], title: string) => !!title && titles.filter((t) => t === title).length === 1;

/** The specs on disk, with the ones this page changed kept, and those that changed on disk underneath them noted. */
function merge(snap: Snapshot, mine: Working[]): Working[] {
  const keys = (specs: Working[]) => new Map(specs.flatMap((w) => nodesOfOutline(w.file, w.outline).map((n) => [n.id, ui(w.file, (n.rule ?? n.story).id)] as const)));
  const before = keys(mine);
  const out: Working[] = [];
  S.conflicts = [];
  for (const d of mine) {
    if (!isDirty(d)) continue;
    if ((snap.specs.find((x) => x.file === d.file)?.hash ?? null) !== d.base) S.conflicts.push(d.file);
    out.push(d);
  }
  for (const f of snap.specs) if (!out.some((o) => o.file === f.file)) out.push(working(f));
  out.sort((a, b) => specOrder(a.file, b.file, snap.specDir));
  // A story or rule stays open, or being edited, across a reload: by what it is called, since its number may change.
  const after = keys(out);
  const idToKey = new Map<string, string>();
  for (const [k, v] of before) idToKey.set(v, k);
  const remap = (id: string) => {
    const key = idToKey.get(id);
    return key ? after.get(key) : id;
  };
  S.open = new Set([...S.open].flatMap((id) => remap(id) ?? []));
  S.collapsedRules = new Set([...S.collapsedRules].flatMap((id) => remap(id) ?? []));
  S.editing = new Set([...S.editing].flatMap((id) => remap(id) ?? []));
  S.items = new Map([...S.items].flatMap(([id, v]) => { const to = remap(id); return to ? [[to, v] as const] : []; }));
  for (const f of [...S.draftGraphs.keys()]) if (!out.some((w) => w.file === f && isDirty(w))) S.draftGraphs.delete(f);
  structureVer++;
  return out;
}

// --- the server ------------------------------------------------------------------------------------------------

/** Which project a request is about; the server's own choice until the page knows. */
const query = () => (S.project ? `?project=${encodeURIComponent(S.project)}` : "");
async function api(route: string, body?: unknown) {
  const res = await fetch(`/api/${route}${query()}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error ?? res.statusText), { status: res.status, body: json });
  return json;
}

export function postSim(body: { module: string; state?: unknown; event?: unknown; by?: unknown }): Promise<SimResult> {
  return api("sim", body) as Promise<SimResult>;
}

export interface PreviewHostInfo { url: string | null; mode: "embedded" | "storybook" | "none"; error?: string }
let previewCache: { project: string; promise: Promise<PreviewHostInfo>; value?: PreviewHostInfo } | undefined;

export function clearPreviewCache() {
  previewCache = undefined;
}

export function cachedPreview(): PreviewHostInfo | undefined {
  return previewCache && previewCache.project === S.project ? previewCache.value : undefined;
}

export function fetchPreview(): Promise<PreviewHostInfo> {
  const project = S.project;
  if (previewCache && previewCache.project === project) return previewCache.promise;
  const entry: { project: string; promise: Promise<PreviewHostInfo>; value?: PreviewHostInfo } = {
    project,
    promise: (api("preview") as Promise<PreviewHostInfo>).then(
      (res) => {
        if (res.url === null) {
          if (previewCache === entry) previewCache = undefined;
        } else {
          entry.value = res;
        }
        return res;
      },
      (err) => { if (previewCache === entry) previewCache = undefined; throw err; },
    ),
  };
  previewCache = entry;
  return entry.promise;
}

export function postGraph(file: string, text: string): Promise<SpecModelGraph> {
  return api("graph", { file, text }) as Promise<SpecModelGraph>;
}

export async function refresh(published?: { specs: Map<string, { text: string | null; outline: Outline }>; history: number }) {
  if (S.publishing && !published) return;
  const snap: Snapshot = await api("project");
  const components: ComponentIndex | undefined = shouldFetchComponents(snap)
    ? await api("components").catch((err: { status?: number }) => {
      if (err?.status === 404) markComponentsUnavailable(snap.project.id);
      return undefined;
    })
    : undefined;
  if (S.publishing && !published) return;
  const acknowledge = (specs: Working[]) => specs.filter((spec) => {
    const sent = published?.specs.get(spec.file);
    if (!sent) return true;
    if (sent.text === null && spec.deleted) return false;
    const disk = snap.specs.find((s) => s.file === spec.file);
    spec.orig = sent.text;
    spec.was = sent.outline;
    if ((disk?.text ?? null) === sent.text) spec.base = disk?.hash ?? null;
    return true;
  });
  if (published) {
    S.specs = acknowledge(S.specs);
    S.history = S.history.slice(published.history).map(acknowledge);
  }
  const hadComponents = Boolean(S.components?.components.length);
  S.snap = snap;
  lastReportedDirty = snap.session.unpublished;
  S.components = components;
  if (!hadComponents && Boolean(components?.components.length)) clearPreviewCache();
  if (!components && (S.view === "components" || S.view === "split")) S.view = "specs";
  S.specs = merge(snap, S.specs);
  if (!S.specs.some((s) => s.file === S.sel)) S.sel = S.specs[0]?.file ?? "";
  redraw();
}

/** Ask the server to act; what it refuses, the page says. */
export function start(route: string, body: unknown = {}) {
  api(route, body).catch((e: Error) => toast(e.message));
}

/** Follow what the server says of the project, loading it all again whenever the connection opens. */
export function connect(): () => void {
  const events = new EventSource(`/api/events${query()}`);
  const load = async () => {
    const { projects, open } = await api("projects") as { projects: { id: string; name: string }[]; open: string };
    S.projects = projects;
    S.project ||= open;
    await Promise.all([refresh(), refreshPrototypes().catch((e: Error) => toast(e.message))]);
  };
  events.onopen = () => { S.offline = false; clearPreviewCache(); load().catch((e: Error) => toast(e.message)); };
  events.onerror = () => { S.offline = true; redraw(); };
  events.addEventListener("files", () => { refresh().catch((e: Error) => toast(e.message)); });
  events.addEventListener("prototypes", () => { refreshPrototypes().catch((e: Error) => toast(e.message)); });
  events.addEventListener("job", (e) => {
    if (!S.snap) return;
    const { session, jobs, check, app } = JSON.parse((e as MessageEvent).data);
    const ended = S.snap.session.job !== "Idle" && session.job === "Idle";
    const moved = S.snap.session.previewing !== session.previewing || S.snap.app.url !== app.url;
    Object.assign(S.snap, { session, jobs, check, app });
    if (moved && S.drawer) findDevice();
    if (ended) refresh().catch((error: Error) => toast(error.message));
    else redraw();
  });
  return () => events.close();
}

// --- what the checks say about each story and rule ----------------------------------------------------------------

/** The spec a result is about, if it is about one. */
const specOf = (r: Result) => (r.where?.startsWith(`${specDir()}/`) ? r.where : S.snap?.specs.find((s) => `${s.module}.ts` === r.where)?.file);
/** Where on the page a result belongs: the rules it concerns, or else its spec. */
export const locate = (r: Result): { file: string; key?: string } | undefined => {
  const file = specOf(r);
  return r.rules?.[0] ?? (file ? { file } : undefined);
};
/**
 * A check's failing results that stop the work: all but review's, which wait on them or on a sign-off. Where the project
 * needs no sign-off, review's are what stop it once nothing else fails.
 */
export function failing(results: Result[] = []): Result[] {
  const stopped = results.filter((r) => !r.ok && studioStageText(r.stage) !== "review" && studioStageText(r.stage) !== "skipped");
  return stopped.length || S.snap?.signOff !== false ? stopped : results.filter((r) => !r.ok && studioStageText(r.stage) === "review");
}

/** Failing check results by the rules they concern (`nodeId`), and by the specs they concern. */
export const failures = once(() => S.snap?.check, () => {
  const byKey = new Map<string, Result[]>();
  const bySpec = new Map<string, Result[]>();
  const add = (map: Map<string, Result[]>, k: string, r: Result) => map.set(k, [...(map.get(k) ?? []), r]);
  for (const r of failing(S.snap?.check?.results)) {
    for (const { file, key } of r.rules ?? []) add(byKey, nodeId(file, key), r);
    for (const file of new Set([...(r.rules ?? []).map((x) => x.file), specOf(r) ?? []].flat())) add(bySpec, file, r);
  }
  return { byKey, bySpec };
});

let pendingRevealRaf = 0;

/** Show the spec a result is about and open the rule it names. */
export function reveal(file: string, key?: string) {
  select(file);
  const spec = S.specs.find((s) => s.file === file);
  const node = spec && key ? nodesOfOutline(file, spec.outline).find((n) => n.key === key) : undefined;
  if (!node) return;
  const id = ui(file, (node.rule ?? node.story).id);
  S.open.add(ui(file, node.story.id));
  S.open.add(id);
  S.collapsedRules.delete(id);
  redraw();
  if (pendingRevealRaf) cancelAnimationFrame(pendingRevealRaf);
  pendingRevealRaf = requestAnimationFrame(() => {
    pendingRevealRaf = 0;
    document.querySelector(`[data-uid="${cssEscape(id)}"]`)?.scrollIntoView({ block: "center" });
  });
}

/** The stages of `pnpm check`, in the order it reports them (SPEC.md, "Stages of `pnpm check`"). */
const STAGES = ["model", "always", "sometimes", "replay", "types", "proof", "tests", "traces", "verify", "explore", "prototype", "review"] as const;
export type StageMark = "passed" | "failed" | "skipped" | "running" | "";
/**
 * Where each stage stands in a check, running or done: failed, passed, skipped (a skipped result names its stages
 * before its reason), or, while it runs, the first stage that has not reported yet. `simulated` counts the proof
 * obligations accepted as simulated only.
 */
export function stagesOf(results: Result[], running: boolean) {
  const skipped = (r: Result) => (studioStageText(r.stage) === "skipped" ? r.summary.split(/ of |: /)[0].split(/, | and /).map(studioStageText) : []);
  let waiting = running;
  return STAGES.map((stage) => {
    const own = results.filter((r) => studioStageText(r.stage) === stage);
    const mark: StageMark = own.some((r) => !r.ok) ? "failed" : own.length ? "passed" : results.some((r) => skipped(r).includes(stage)) ? "skipped"
      : waiting ? "running" : "";
    if (mark === "running") waiting = false;
    const simulated = own.reduce((n, r) => n + Number(/of which (\d+) are simulated only/.exec(r.summary)?.[1] ?? 0), 0);
    return { stage, mark, simulated };
  });
}
/** What review asks of a story or rule, if anything. */
export const reviewOf = (spec: Working, key: string) => S.snap?.review.find((r) => r.file === spec.file && r.key === key)?.status;
/** How much waits for sign-off in one spec. */
export const reviewCount = (file: string) => S.snap?.review.filter((r) => r.file === file).length ?? 0;

// --- edits: outline events -----------------------------------------------------------------------------------------

/** Where a story or rule is now: its spec, and its position (spec/outline.md, "Positions"). */
export function find(id: string) {
  for (const spec of S.specs) for (const [s, story] of spec.outline.stories.entries()) {
    if (ui(spec.file, story.id) === id) return { spec, s, story };
    const r = story.rules.findIndex((x) => ui(spec.file, x.id) === id);
    if (r >= 0) return { spec, s, story, r, rule: story.rules[r] };
  }
}
/** Apply events to a spec's outline, all or none: false, and nothing changed, if the outline refuses one. */
export function apply(spec: Working, ...events: Edit[]) {
  let o = spec.outline;
  for (const e of events) {
    if (!enabled(o, e)) return false;
    o = step(o, e);
  }
  spec.outline = o;
  if (events.some((e) => e.type !== "editRule")) structureVer++;
  redraw();
  return true;
}
/** Every change but typing is undoable; typing is undone a whole edit at a time. A copy shares its outlines and texts, which no edit changes. */
function remember() {
  S.history.push(S.specs.map((s) => ({ ...s })));
  if (S.history.length > 50) S.history.shift();
}
export function change(fn: () => boolean | void, message?: string) {
  remember();
  if (fn() === false) { S.specs = S.history.pop()!; return toast("The outline does not allow that"); }
  structureVer++;
  redraw();
  if (message) toast(message, { label: "Undo", run: undo });
}
export function undo() {
  const was = S.history.pop();
  if (!was) return;
  S.specs = was;
  S.editing.clear();
  S.items.clear();
  S.draftGraphs.clear();
  structureVer++;
  redraw();
}

let pendingFocusRaf = 0;
/** Focus after the next redraw, keeping an active field's selection (spec/outline.md, "A rule's heading and body can be changed"). */
export const focusLater = (selector: string) => {
  if (pendingFocusRaf) cancelAnimationFrame(pendingFocusRaf);
  pendingFocusRaf = requestAnimationFrame(() => {
    pendingFocusRaf = 0;
    const el = document.querySelector<HTMLInputElement>(selector);
    if (!el || el === document.activeElement) return;
    el.focus();
    if ("selectionStart" in el && el.value !== undefined) el.selectionStart = el.selectionEnd = el.value.length;
  });
};
/** Focus the line of a story or rule (./Spec.tsx, `Row`). */
export const focusRow = (id: string) => focusLater(`[data-uid="${cssEscape(id)}"] [data-row]`);

/** Open a story or rule for editing, as one undoable change. */
export function editNode(id: string, undoable = true) {
  if (undoable && !S.editing.has(id)) remember();
  const found = find(id);
  if (found?.rule && !S.items.has(id)) {
    const parsed = itemsOf(found.rule.body);
    S.items.set(id, parsed.length ? parsed.map((item) => makeEditableItem(item.quint, item.text)) : [makeEditableItem(false, "")]);
  }
  S.editing.add(id);
  S.open.add(id);
  redraw();
  focusLater(`[data-uid="${cssEscape(id)}"] input[data-heading]`);
}
/** Stop editing a story or rule; its edits stay in the working copy. */
export function doneEditing(id: string) {
  S.editing.delete(id);
  S.items.delete(id);
  redraw();
}
export function toggle(id: string) {
  if (!S.open.delete(id)) S.open.add(id);
  redraw();
}
export function select(file: string, keepView = false) {
  S.sel = file;
  if (!keepView || S.view === "components" || S.view === "prototypes") S.view = "specs";
  S.peekComponent = undefined;
  redraw();
}

// spec/outline.md, "Story: Shape the outline"
export function addStory(spec: Working) {
  const id = spec.outline.counter;
  change(() => apply(spec, { type: "addStory", at: spec.outline.stories.length, title: "Story:", body: "\n", origin: "" }) && editNode(ui(spec.file, id), false));
}
export function addRule(spec: Working, s: number) {
  const id = spec.outline.counter;
  S.open.add(ui(spec.file, spec.outline.stories[s].id));
  change(() => apply(spec, { type: "addRule", s, at: spec.outline.stories[s].rules.length, title: "", body: "\n", origin: "" }) && editNode(ui(spec.file, id), false));
}
/** Add a rule (and its story if missing) from the visual StateGraph editor, as real outline events. */
export function addRuleFromGraph(spec: Working, storyTitle: string, heading: string, quint: string, prose = ""): boolean {
  const title = storyTitle.trim() || "Story: Transitions";
  const ruleTitle = heading.trim();
  if (!ruleTitle) return false;
  const items: Item[] = [
    ...(prose.trim() ? [{ quint: false, text: prose.trim() }] : []),
    ...(quint.trim() ? [{ quint: true, text: quint.trim() }] : []),
  ];
  const body = items.length ? bodyOf(items) : "\n";
  let ok = false;
  change(() => {
    const existing = spec.outline.stories.findIndex((s) => s.title.trim() === title);
    if (existing >= 0) {
      ok = apply(spec, { type: "addRule", s: existing, at: spec.outline.stories[existing].rules.length, title: ruleTitle, body, origin: "" });
    } else {
      const at = spec.outline.stories.length;
      ok = apply(
        spec,
        { type: "addStory", at, title, body: "\n", origin: "" },
        { type: "addRule", s: at, at: 0, title: ruleTitle, body, origin: "" },
      );
    }
    return ok;
  }, `Added “${ruleTitle}”`);
  if (ok) {
    const text = publishedText(spec);
    if (text !== null) void postGraph(spec.file, text).then((g) => { S.draftGraphs.set(spec.file, g); redraw(); }).catch(() => undefined);
  }
  return ok;
}
export function removeNode(id: string) {
  const f = find(id);
  if (!f) return;
  change(() => apply(f.spec, f.rule ? { type: "removeRule", s: f.s, r: f.r! } : { type: "removeStory", s: f.s }), `Deleted “${(f.rule ?? f.story).title.trim() || "untitled"}”`);
}
/** A story's heading and text, or a rule's heading and blocks, as one outline event (spec/outline.md). */
export function editStory(id: string, title: string, body: string) {
  const f = find(id);
  if (f) apply(f.spec, { type: "editStory", s: f.s, title, body });
}
export function editRule(id: string, title: string, items = S.items.get(id)!) {
  const f = find(id);
  if (f?.rule) apply(f.spec, { type: "editRule", s: f.s, r: f.r!, title, body: bodyOf(items) });
}
export function retitle(spec: Working, title: string, body: string) {
  apply(spec, { type: "retitle", title, body: textBody(body) });
}

/** The events that put a story, and its rules after it, into another spec at position `at`. */
const storyInto = (at: number, story: Story): Edit[] => [
  { type: "addStory", at, title: story.title, body: story.body, origin: story.origin },
  ...story.rules.map((r, i): Edit => ({ type: "addRule", s: at, at: i, title: r.title, body: r.body, origin: r.origin })),
];

function applyPair(firstSpec: Working, firstEvents: Edit[], secondSpec: Working, secondEvents: Edit[]) {
  let first = firstSpec.outline;
  for (const e of firstEvents) {
    if (!enabled(first, e)) return false;
    first = step(first, e);
  }
  let second = secondSpec.outline;
  for (const e of secondEvents) {
    if (!enabled(second, e)) return false;
    second = step(second, e);
  }
  firstSpec.outline = first;
  secondSpec.outline = second;
  structureVer++;
  redraw();
  return true;
}

/**
 * Move a story or rule before or after another, into a story, or to the end of another spec: one outline event for
 * a move within a spec, and a removal and additions, keeping each one's key, for a move between specs.
 */
export function move(dragged: string, target: { uid?: string; where?: "before" | "after"; spec?: string }) {
  const from = find(dragged);
  if (!from || dragged === target.uid) return;
  change(() => {
    if (target.spec) {
      const into = S.specs.find((s) => s.file === target.spec);
      if (!into) return false;
      if (!from.rule) return applyPair(into, storyInto(into.outline.stories.length, from.story), from.spec, [{ type: "removeStory", s: from.s }]);
      const last = into.outline.stories.length - 1;
      if (last < 0) return false;
      const r = from.rule;
      return applyPair(into, [{ type: "addRule", s: last, at: into.outline.stories[last].rules.length, title: r.title, body: r.body, origin: r.origin }], from.spec, [{ type: "removeRule", s: from.s, r: from.r! }]);
    }
    const to = target.uid ? find(target.uid) : undefined;
    if (!to) return false;
    const after = target.where === "after" ? 1 : 0;
    if (to.spec !== from.spec) {
      if (!from.rule) return applyPair(to.spec, storyInto(to.s + after, from.story), from.spec, [{ type: "removeStory", s: from.s }]);
      const at = to.rule ? to.r! + after : to.story.rules.length;
      const r = from.rule;
      return applyPair(to.spec, [{ type: "addRule", s: to.s, at, title: r.title, body: r.body, origin: r.origin }], from.spec, [{ type: "removeRule", s: from.s, r: from.r! }]);
    }
    if (!from.rule) {
      const dest = to.s + after - (from.s < to.s + after ? 1 : 0);
      return apply(from.spec, { type: "moveStory", s: from.s, dest });
    }
    const at = to.rule ? to.r! + after - (to.s === from.s && from.r! < to.r! + after ? 1 : 0) : to.story.rules.length - (to.s === from.s ? 1 : 0);
    return apply(from.spec, { type: "moveRule", s: from.s, r: from.r!, dest: to.s, at });
  });
}
export function nudge(id: string, by: number) {
  const f = find(id);
  if (!f) return;
  change(() => apply(f.spec, f.rule ? { type: "moveRule", s: f.s, r: f.r!, dest: f.s, at: f.r! + by } : { type: "moveStory", s: f.s, dest: f.s + by }));
  focusRow(id);
}

/**
 * A new spec at `spec/<path>/index.md`, empty and unpublished, linked from the nearest spec above it, so publishing
 * hands both to the agent (spec/index.md, "Story: Edit, then publish").
 */
export function newSpec(path: string) {
  const dir = specDir();
  const file = `${dir}/${path}/index.md`;
  if (!/^([a-z][A-Za-z0-9]*\/)*[a-z][A-Za-z0-9]*$/.test(path)) return toast("A spec's path is names like billing or billing/payments");
  if (S.specs.some((s) => s.file === file || s.file === `${dir}/${path}.md`)) return toast(`${file} already exists`);
  const name = path.split("/").pop()!;
  const empty: Outline = { title: name[0].toUpperCase() + name.slice(1), body: "\n", stories: [], counter: 1 };
  change(() => {
    S.specs.push({ file, base: null, orig: null, was: empty, outline: empty, deleted: false });
    const dirs = path.split("/");
    for (let n = dirs.length - 1; n >= 0; n--) {
      const parent = S.specs.find((s) => s.file === `${dir}/${[...dirs.slice(0, n), "index.md"].join("/")}` && !s.deleted);
      if (!parent) continue;
      retitle(parent, parent.outline.title, `${parent.outline.body.trim()}\n\n[${empty.title}](./${dirs.slice(n).join("/")}/)`);
      break;
    }
    S.sel = file;
  }, `${file} will be written on publish`);
}
export const deleteSpec = (spec: Working, deleted: boolean) => change(() => { spec.deleted = deleted; }, deleted ? `${spec.file} will be deleted on publish` : undefined);

/** A spec changed on disk while this page edits it: keep these edits over it, or take what is on disk. */
export function keepMine(file: string) {
  const fresh = S.snap!.specs.find((s) => s.file === file);
  const mine = S.specs.find((s) => s.file === file)!;
  mine.base = fresh?.hash ?? null;
  mine.orig = fresh?.text ?? null;
  S.conflicts = S.conflicts.filter((f) => f !== file);
  redraw();
}
export function takeTheirs(file: string) {
  const fresh = S.snap!.specs.find((s) => s.file === file);
  S.specs = S.specs.flatMap((s) => (s.file !== file ? [s] : fresh ? [working(fresh)] : []));
  S.conflicts = S.conflicts.filter((f) => f !== file);
  const prefix = `${file}#`;
  for (const id of [...S.editing]) if (id.startsWith(prefix)) S.editing.delete(id);
  for (const id of [...S.items.keys()]) if (id.startsWith(prefix)) S.items.delete(id);
  S.draftGraphs.delete(file);
  redraw();
}
// spec/index.md, "Edits stay in the page until they are published or discarded"
export const discard = () => change(() => { S.specs = S.snap!.specs.map(working); S.conflicts = []; S.editing.clear(); S.items.clear(); S.draftGraphs.clear(); });

export type StageState = "idle" | "todo" | "active" | "running" | "ok" | "bad";
export interface PipelineStep { name: string; state: StageState; count: number; label: string }

export function pipelineSteps(): PipelineStep[] {
  const snap = S.snap;
  const dirty = dirtySpecs().length;
  if (!snap) return [];
  const { job: running, verdict, waiting } = snap.session;
  const blocking = failing(snap.check?.results).length;
  const review = snap.review.length;
  return [
    { name: "Edit", state: dirty ? "active" : "idle", count: dirty, label: dirty ? `${dirty} specs changed` : "nothing unpublished" },
    { name: "Publish", state: dirty ? "todo" : waiting ? "ok" : "idle", count: 0, label: dirty ? "waiting to publish" : waiting ? "published" : "nothing to publish" },
    { name: "Sync", state: running === "Syncing" ? "running" : waiting ? "todo" : "ok", count: waiting, label: waiting ? `${waiting} changes for the agent` : "in step" },
    {
      name: "Check",
      state: running === "Checking" ? "running" : verdict === "Unknown" ? "idle" : verdict === "Failing" ? "bad" : "ok",
      count: blocking,
      label: { Unknown: "not checked since the specs changed", Failing: `${blocking} failing`, Reviewable: "only review left", Green: "all green" }[verdict],
    },
    ...(snap.signOff ? [{ name: "Sign off", state: running === "SigningOff" ? "running" : review ? "todo" : verdict === "Green" ? "ok" : "idle", count: review, label: review ? `${review} to review` : "nothing to review" } satisfies PipelineStep] : []),
  ];
}

// --- publishing ------------------------------------------------------------------------------------------------------

export async function publish(force = false): Promise<void> {
  if (S.publishing) return;
  const dirty = dirtySpecs();
  const submitted = new Map(dirty.map((spec) => [spec.file, { text: publishedText(spec), outline: spec.outline }]));
  const history = S.history.length;
  // What each story and rule was on disk, so the manifest can say what moved and what was renamed.
  const origins = dirty.filter((s) => !s.deleted).flatMap((spec) => nodesOfOutline(spec.file, spec.outline).map((n) => [n.id, (n.rule ?? n.story).origin || null]));
  S.publishing = true;
  try {
    await api("publish", { files: dirty.map((s) => ({ file: s.file, base: s.base, text: submitted.get(s.file)!.text })), origins, force });
  } catch (e: unknown) {
    S.publishing = false;
    const err = e as Error & { status?: number; body?: { conflicts?: string[] } };
    if (err.status !== 409 || !err.body?.conflicts) return toast(err.message);
    S.overwrite = err.body.conflicts;
    return redraw();
  }
  // spec/index.md, "Edits stay in the page until they are published or discarded"
  try { await refresh({ specs: submitted, history }); }
  catch (e) {
    S.publishing = false;
    return toast(`Published; could not reload: ${(e as Error).message}`);
  }
  S.publishing = false;
  redraw();
  toast("Published");
}
