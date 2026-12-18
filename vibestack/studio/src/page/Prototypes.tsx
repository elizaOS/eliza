import { useMemo, useState } from "react";
import { Alert, Button, EmptyState, Skeleton, Textarea, cn, focusRing } from "@repo/ui";
import type { ProtoMode, PrototypeFile, PrototypeNote } from "../prototype-types.ts";
import {
  S,
  attachProtoFrame,
  clearProtoPick,
  focusProtoNote,
  mutatePrototypeNote,
  openPrototype,
  prototypeUrl,
  reloadPrototype,
  reveal,
  setProtoMode,
  setProtoNotesOpen,
  setProtoViewport,
  startProtoPageNote,
  useStudio,
  type ProtoPickDraft,
} from "./studio.ts";
import { storyKey } from "../markdown.ts";
import { Icon, IconButton, InspectorToggle, Tooltip, ViewportToggle } from "./text.tsx";

// eslint-disable-next-line no-control-regex
export function protoNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function protoNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const protoNameValueIdFields = new Set(["vp", "mode", "viewport", "kind", "type", "source"])
const protoNameValueSourceFields = new Set([])
export function protoNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (protoNameValueIdFields.has(field)) return protoNameText(value)
    if (protoNameValueSourceFields.has(field)) return protoNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(protoNameValue(item, depth + 1, seen, field))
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
      const clean = protoNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (protoNameValueIdFields.has(field) || protoNameValueSourceFields.has(field)) ? field : clean
      const cleaned = protoNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function protoNameName(value: unknown): string {
  return typeof value === "string" ? protoNameText(value) : ""
}

type NotesScope = "page" | "all";

function AnchorPreview({ sel, txt }: { sel?: string; txt?: string }) {
  if (!sel && !txt) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      {sel && <code className="max-w-full truncate font-mono">{sel}</code>}
      {txt && <span className="max-w-full truncate">“{txt}”</span>}
    </div>
  );
}

function NoteComposer({ pick: rawPick }: { pick: ProtoPickDraft }) {
  const pick = protoNameValue(rawPick) as ProtoPickDraft;
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    const res = await mutatePrototypeNote({
      op: "add",
      file: pick.file,
      xy: pick.xy,
      ...(pick.sel ? { sel: pick.sel } : {}),
      ...(pick.txt ? { txt: pick.txt } : {}),
      ...(pick.at ? { at: pick.at } : {}),
      ...(pick.vp ? { vp: pick.vp } : {}),
      note: trimmed,
    });
    setSaving(false);
    if (res) {
      setText("");
      clearProtoPick();
    }
  };

  return (
    <form
      className="flex flex-col gap-2 rounded-md border border-primary/50 bg-background p-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-mono text-xs text-muted-foreground">
          {pick.sel || pick.txt ? pick.file : `Page note · ${pick.file}`}
        </span>
        {pick.vp === "m" && (
          <Tooltip label="Mobile viewport" align="right">
            <span aria-label="Mobile viewport" className="text-muted-foreground">
              <Icon name="mobile" className="size-3" />
            </span>
          </Tooltip>
        )}
      </div>
      <AnchorPreview sel={pick.sel} txt={pick.txt} />
      <Textarea
        autoFocus
        rows={2}
        value={text}
        disabled={saving}
        aria-label="Prototype note"
        placeholder="Write feedback…"
        className="min-h-16 text-xs"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            clearProtoPick();
          }
        }}
      />
      <div className="flex items-center justify-end gap-1.5">
        <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={saving} onClick={clearProtoPick}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" size="sm" className="h-7 px-2.5 text-xs" disabled={saving || !text.trim()}>
          Save
        </Button>
      </div>
    </form>
  );
}

function NoteCard({
  note: rawNote,
  pinNum,
  active,
  showFile,
}: {
  note: PrototypeNote;
  pinNum: number;
  active: boolean;
  showFile: boolean;
}) {
  const note = protoNameValue(rawNote) as PrototypeNote;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.note);
  const [busy, setBusy] = useState(false);

  const startEdit = () => {
    setDraft(note.note);
    setEditing(true);
  };

  const saveEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed || busy) return;
    if (trimmed === note.note) {
      setEditing(false);
      return;
    }
    setBusy(true);
    const res = await mutatePrototypeNote({ op: "edit", id: note.id, note: trimmed });
    setBusy(false);
    if (res) setEditing(false);
  };

  const resolve = async () => {
    if (busy) return;
    setBusy(true);
    await mutatePrototypeNote({ op: "delete", id: note.id });
    setBusy(false);
  };

  return (
    <article
      aria-label={`Note ${pinNum}`}
      className={cn(
        "group flex flex-col gap-1.5 rounded-md border p-2.5 transition-colors duration-fast",
        active ? "border-primary bg-accent/40" : "border-border bg-background hover:bg-accent/30",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => focusProtoNote(note)}
          className={cn(focusRing, "flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left")}
        >
          <span
            className={cn(
              "grid size-5 flex-none place-items-center rounded-full text-xs font-semibold tabular-nums",
              active ? "bg-primary text-primary-foreground" : "bg-muted text-foreground",
            )}
          >
            {pinNum}
          </span>
          {showFile && <span className="truncate font-mono text-xs text-muted-foreground">{note.file}</span>}
          {note.vp === "m" && (
            <span aria-label="Mobile viewport" title="Mobile viewport" className="text-muted-foreground">
              <Icon name="mobile" className="size-3" />
            </span>
          )}
        </button>
        {!editing && (
          <div className="flex flex-none items-center gap-0.5 opacity-70 transition-opacity duration-fast group-focus-within:opacity-100 group-hover:opacity-100">
            <IconButton name="edit" label="Edit note" disabled={busy} onClick={startEdit} />
            <IconButton name="check" label="Resolve note" align="right" disabled={busy} onClick={() => void resolve()} />
          </div>
        )}
      </div>

      <AnchorPreview sel={note.sel} txt={note.txt} />

      {editing ? (
        <div className="flex flex-col gap-2">
          <Textarea
            autoFocus
            rows={2}
            value={draft}
            disabled={busy}
            aria-label="Edit note"
            className="min-h-16 text-xs"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void saveEdit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditing(false);
              }
            }}
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="button" variant="primary" size="sm" className="h-7 px-2.5 text-xs" disabled={busy || !draft.trim()} onClick={() => void saveEdit()}>
              Save
            </Button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => focusProtoNote(note)}
          className={cn(focusRing, "w-full rounded-sm text-left text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground")}
        >
          {note.note}
        </button>
      )}
    </article>
  );
}

function NotesPanel({
  files,
  activeFile,
  notes,
}: {
  files: readonly PrototypeFile[];
  activeFile: PrototypeFile;
  notes: readonly PrototypeNote[];
}) {
  const [scope, setScope] = useState<NotesScope>("page");
  const effectiveScope: NotesScope = files.length > 1 ? scope : "page";

  const pinNumbers = useMemo(() => {
    const counts = new Map<string, number>();
    const map = new Map<string, number>();
    for (const n of notes) {
      const next = (counts.get(n.file) ?? 0) + 1;
      counts.set(n.file, next);
      map.set(n.id, next);
    }
    return map;
  }, [notes]);

  const visibleNotes = useMemo(
    () => (effectiveScope === "all" ? notes : notes.filter((n) => n.file === activeFile.file)),
    [effectiveScope, notes, activeFile.file],
  );

  return (
    <aside aria-label="Prototype notes" className="flex min-h-0 flex-col border-l border-border bg-card max-xl:border-t max-xl:border-l-0">
      <div className="flex h-10 flex-none items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-foreground">Notes</span>
          {visibleNotes.length > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">{visibleNotes.length}</span>
          )}
          {files.length > 1 && (
            <div role="group" aria-label="Notes scope" className="flex items-center rounded-md bg-muted p-0.5">
              {(["page", "all"] as const).map((next) => (
                <button
                  key={next}
                  type="button"
                  aria-pressed={effectiveScope === next}
                  onClick={() => setScope(next)}
                  className={cn(
                    focusRing,
                    "rounded-sm px-2 py-0.5 text-xs font-medium transition-colors duration-fast",
                    effectiveScope === next ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {next === "page" ? "Page" : "All"}
                </button>
              ))}
            </div>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs"
          onClick={() => startProtoPageNote(activeFile.file)}
        >
          <Icon name="plus" className="size-3" />
          Page note
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">
        {S.protoPick && (
          <NoteComposer
            key={`${S.protoPick.file}:${S.protoPick.xy.join(",")}:${S.protoPick.sel ?? ""}`}
            pick={S.protoPick}
          />
        )}
        {visibleNotes.length > 0 ? (
          visibleNotes.map((note) => (
            <NoteCard
              key={note.id}
              note={note}
              pinNum={pinNumbers.get(note.id) ?? 1}
              active={S.activeProtoNoteId === note.id}
              showFile={effectiveScope === "all" && files.length > 1}
            />
          ))
        ) : !S.protoPick ? (
          <p className="py-8 text-center text-xs text-muted-foreground">No notes</p>
        ) : null}
      </div>
    </aside>
  );
}

function StoryLinks({ file }: { file: PrototypeFile }) {
  if (!file.stories?.length) return null;
  const links = new Set(file.stories);
  const found = S.specs.filter((spec) => !spec.deleted).flatMap((spec) => spec.outline.stories
    .map((story) => ({ file: spec.file, title: story.title.trim(), id: spec.file + ', "' + story.title.trim() + '"' }))
    .filter((story) => links.has(story.id)));
  if (found.length === 1 && links.size === 1) {
    const story = found[0];
    return <button type="button" className={cn(focusRing, "truncate text-xs text-primary hover:underline")}
      title={story.file} onClick={() => reveal(story.file, storyKey(story.title))}>{story.title}</button>;
  }
  return (
    <select aria-label="Open linked story" value="" className={cn(focusRing, "max-w-48 truncate bg-card text-xs text-primary")}
      onChange={(e) => {
        const target = found.find((story) => story.id === e.target.value);
        if (target) reveal(target.file, storyKey(target.title));
      }}>
      <option value="" disabled>{found.length} linked {found.length === 1 ? "story" : "stories"}{found.length < links.size ? " · check links" : ""}</option>
      {found.map((story) => <option key={story.id} value={story.id}>{story.title} · {story.file}</option>)}
    </select>
  );
}

function PrototypeToolbar({
  files,
  activeFile,
  openTabUrl,
  totalOpenNotes,
}: {
  files: readonly PrototypeFile[];
  activeFile: PrototypeFile;
  openTabUrl: string;
  totalOpenNotes: number;
}) {
  const modeItems: { id: ProtoMode; label: string }[] = [
    { id: "interact", label: "Interact" },
    { id: "comment", label: "Comment" },
  ];

  return (
    <div className="flex h-10 flex-none items-center justify-between gap-2 border-b border-border bg-card px-4">
      <div className="flex min-w-0 items-center gap-2">
        {S.railCollapsed && files.length > 1 ? (
          <select
            aria-label="Prototype file"
            value={activeFile.file}
            onChange={(e) => openPrototype(e.target.value)}
            className={cn(focusRing, "max-w-56 truncate rounded-md border border-transparent bg-transparent py-1 pr-2 font-mono text-xs font-medium text-foreground hover:bg-accent")}
          >
            {files.map((f) => (
              <option key={f.file} value={f.file}>
                {f.title && f.title !== f.file ? `${f.title} (${f.file})` : f.file}
              </option>
            ))}
          </select>
        ) : (
          <span title={activeFile.file} className="truncate font-mono text-xs text-foreground">
            {activeFile.file}
          </span>
        )}
        <StoryLinks file={activeFile} />
      </div>

      <div className="flex flex-none items-center gap-1.5">
        <Tooltip label="Toggle Interact / Comment" shortcut="C">
          <div role="group" aria-label="Prototype mode" className="flex items-center rounded-md bg-muted p-0.5">
            {modeItems.map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={protoNameText(S.protoMode) === m.id}
                onClick={() => setProtoMode(m.id)}
                className={cn(
                  focusRing,
                  "flex items-center gap-1 rounded-sm px-2 py-0.5 text-xs font-medium transition-colors duration-fast",
                  protoNameText(S.protoMode) === m.id ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {m.id === "comment" && <Icon name="comment" className="size-3" />}
                <span>{m.label}</span>
              </button>
            ))}
          </div>
        </Tooltip>

        <ViewportToggle viewport={protoNameText(S.protoViewport) as typeof S.protoViewport} onChange={setProtoViewport} />

        <IconButton name="refresh" label="Reload prototype" onClick={reloadPrototype} />

        <Tooltip label="Open in new tab" align="right">
          <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground" asChild>
            <a href={openTabUrl} target="_blank" rel="noopener noreferrer" aria-label="Open in new tab">
              <Icon name="external" className="size-3.5" />
            </a>
          </Button>
        </Tooltip>

        <InspectorToggle
          open={S.protoNotesOpen}
          onToggle={() => setProtoNotesOpen(!S.protoNotesOpen)}
          label={S.protoNotesOpen ? "Hide notes" : "Show notes"}
          count={totalOpenNotes}
        />
      </div>
    </div>
  );
}

export function Prototypes() {
  useStudio();
  const snap = protoNameValue(S.prototypes) as typeof S.prototypes;

  if (!snap) {
    return (
      <div className="mx-auto flex w-full max-w-220 flex-col gap-4 px-8 pt-6">
        <Skeleton className="h-8 w-1/3" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const activeFile = snap.files.find((f) => f.file === S.selectedProto) ?? snap.files[0];

  if (!activeFile) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {snap.notesError && (
          <div className="flex-none px-6 pt-4">
            <Alert variant="destructive" className="whitespace-pre-wrap">{snap.notesError}</Alert>
          </div>
        )}
        <div className="flex flex-1 items-center justify-center p-8">
          <EmptyState title="No prototypes yet" icon={<Icon name="prototype" className="size-8" />}>
            <p className="max-w-xs text-xs text-muted-foreground">
              Add HTML files under prototype/ to preview and annotate them here.
            </p>
          </EmptyState>
        </div>
      </div>
    );
  }

  const frameFile = S.protoFrameFile && snap.files.some((f) => f.file === S.protoFrameFile)
    ? S.protoFrameFile
    : activeFile.file;
  const frameSrc = prototypeUrl(snap.slot, snap.token, frameFile, snap.filesStamp);
  const openTabUrl = prototypeUrl(snap.slot, snap.token, activeFile.file, snap.filesStamp);
  const frameKey = `${snap.slot}:${frameFile}:${snap.filesStamp}:${S.protoReloadNonce}`;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {snap.notesError && (
        <div className="flex-none border-b border-border bg-background px-4 py-2">
          <Alert variant="destructive" className="whitespace-pre-wrap">{snap.notesError}</Alert>
        </div>
      )}

      <div
        className={cn(
          "grid min-h-0 flex-1 max-xl:grid-cols-1",
          S.protoNotesOpen ? "grid-cols-[minmax(0,1fr)_348px] max-xl:grid-rows-[minmax(0,1fr)_minmax(180px,38%)]" : "grid-cols-1",
        )}
      >
        <div className="flex min-h-0 flex-col bg-background">
          <PrototypeToolbar
            files={snap.files}
            activeFile={activeFile}
            openTabUrl={openTabUrl}
            totalOpenNotes={snap.notes.length}
          />
          <div className={cn("flex min-h-0 flex-1 flex-col overflow-auto", protoNameText(S.protoViewport) === "mobile" && "p-4")}>
            <iframe
              key={frameKey}
              ref={attachProtoFrame}
              title={activeFile.title || activeFile.file}
              src={frameSrc}
              sandbox="allow-scripts allow-forms"
              className={cn(
                "w-full flex-1 bg-card transition-all duration-fast",
                protoNameText(S.protoViewport) === "mobile" ? "mx-auto max-w-sm rounded-lg border border-border shadow-sm" : "border-0",
              )}
            />
          </div>
        </div>

        {S.protoNotesOpen && (
          <NotesPanel files={snap.files} activeFile={activeFile} notes={snap.notes} />
        )}
      </div>
    </div>
  );
}
