// The 224px left navigation rail: specs with an inline Outline TOC, hierarchical Layouts and Primitives, and ⌘K jump.
import { useMemo, useState, type ReactNode } from "react";
import { Input, Skeleton, cn, focusRing } from "@repo/ui";
import type { Component, ComponentIndex } from "../../../stories/emit.ts";
import { splitComponents } from "./componentsModel.ts";
import {
  S, cssEscape, deleteSpec, dragging, failures, find, focusLater, graphOf, isDirty, move, newSpec, openComponent, openPrototype,
  openStateFocus, redraw, reviewCount, select, setCmdOpen, specDir, specLabel, ui, type Working,
} from "./studio.ts";
import { Dot, Icon, IconButton, type Mark } from "./text.tsx";

// eslint-disable-next-line no-control-regex
export function railNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function railNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const railNameValueIdFields = new Set(["view", "verdict", "kind", "name", "source"])
const railNameValueSourceFields = new Set([])
export function railNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (railNameValueIdFields.has(field)) return railNameText(value)
    if (railNameValueSourceFields.has(field)) return railNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(railNameValue(item, depth + 1, seen, field))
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
      const clean = railNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (railNameValueIdFields.has(field) || railNameValueSourceFields.has(field)) ? field : clean
      const cleaned = railNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function railNameName(value: unknown): string {
  return typeof value === "string" ? railNameText(value) : ""
}

const DOCS = "https://vibestack.fun/docs";

function StoryToc({ spec: rawSpec }: { spec: Working }) {
  const spec = railNameValue(rawSpec) as Working;
  if (!spec.outline.stories.length) return null;
  const jump = (storyId: number) => {
    const id = ui(spec.file, storyId);
    S.open.add(id);
    redraw();
    requestAnimationFrame(() => document.querySelector(`[data-uid="${cssEscape(id)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" }));
  };
  return (
    <div className="mt-1 ml-3 flex flex-col gap-0.5 border-l border-border pl-2">
      {spec.outline.stories.map((story) => {
        const id = ui(spec.file, story.id);
        const open = S.open.has(id);
        const label = story.title.replace(/^Story:\s*/, "").trim() || "Untitled";
        return (
          <button key={story.id} type="button" onClick={() => jump(story.id)}
            className={cn(focusRing, "flex items-center justify-between gap-2 rounded-sm px-2 py-1 text-left text-xs transition-colors duration-fast hover:bg-accent",
              open ? "font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>
            <span className="truncate">{label}</span>
            <span className="text-xs text-muted-foreground tabular-nums">{story.rules.length}</span>
          </button>
        );
      })}
    </div>
  );
}

function StateToc({ spec: rawSpec }: { spec: Working }) {
  const spec = railNameValue(rawSpec) as Working;
  const [statesOpen, setStatesOpen] = useState(true);
  const [edgesOpen, setEdgesOpen] = useState(true);
  const graph = graphOf(spec.file);
  if (!graph || !graph.nodes.length) return null;
  const seen = new Set<string>();
  const transitions = graph.edges.filter((e) => {
    if (seen.has(e.name)) return false;
    seen.add(e.name);
    return true;
  });
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div>
        <button type="button" aria-expanded={statesOpen} onClick={() => setStatesOpen((v) => !v)}
          className={cn(focusRing, "flex w-full items-center gap-1 rounded-sm px-2 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground")}>
          <Icon name="chev" className={cn("size-3 transition-transform duration-fast", statesOpen && "rotate-90")} />
          <span className="flex-1">States</span>
          <span className="tabular-nums">{graph.nodes.length}</span>
        </button>
        {statesOpen && graph.nodes.map((n) => (
          <button key={n.id} type="button" onClick={() => openStateFocus(spec.file, { node: n.id })}
            className={cn(focusRing, "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent", S.focusNode === n.id && "bg-accent font-medium text-foreground")}>
            <Dot mark={n.initial ? "dirty" : n.goal ? "ok" : ""} label={n.initial ? "initial state" : n.goal ? "goal state" : "state"} />
            <span className="flex-1 truncate">{n.label}</span>
          </button>
        ))}
      </div>
      {transitions.length > 0 && (
        <div>
          <button type="button" aria-expanded={edgesOpen} onClick={() => setEdgesOpen((v) => !v)}
            className={cn(focusRing, "flex w-full items-center gap-1 rounded-sm px-2 py-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground")}>
            <Icon name="chev" className={cn("size-3 transition-transform duration-fast", edgesOpen && "rotate-90")} />
            <span className="flex-1">Transitions</span>
            <span className="tabular-nums">{transitions.length}</span>
          </button>
          {edgesOpen && transitions.map((e) => (
            <button key={e.id} type="button" onClick={() => openStateFocus(spec.file, { edge: e.name })}
              className={cn(focusRing, "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent", S.focusEdge === e.name && "bg-accent font-medium text-foreground")}>
              <span className="truncate font-mono">{e.name}</span>
              <span className="truncate text-xs text-muted-foreground">{e.from === e.to ? `${e.from} ↺` : `${e.from} → ${e.to}`}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function TreeHeader({ title, open, onToggle, current, onOpen, count, children }: {
  title: string; open: boolean; onToggle: () => void; current: boolean; onOpen: () => void; count: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-0.5">
      <button type="button" aria-label={`${open ? "Collapse" : "Expand"} ${title.toLowerCase()}`} aria-expanded={open} onClick={onToggle}
        className={cn(focusRing, "grid size-6 flex-none place-items-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground")}>
        <Icon name="chev" className={cn("size-3 transition-transform duration-fast", open && "rotate-90")} />
      </button>
      <button type="button" aria-current={current || undefined} onClick={onOpen}
        className={cn(focusRing, "flex min-w-0 flex-1 items-center justify-between rounded-md px-1.5 py-1 text-left text-xs font-semibold hover:bg-accent", current && "bg-accent text-foreground")}>
        <span>{title}</span>
        {count}
      </button>
      {children}
    </div>
  );
}

function ComponentTree({ index: rawIndex }: { index: ComponentIndex }) {
  const index = railNameValue(rawIndex) as ComponentIndex;
  const [open, setOpen] = useState(true);
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState("");
  const { layouts, primitives } = useMemo(() => splitComponents(index), [index]);
  const inComponents = railNameText(S.view) === "components" || railNameText(S.view) === "split";
  const words = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (c: Component) => !words.length || words.every((w) => `${c.name} ${c.package} ${c.model?.spec ?? ""}`.toLowerCase().includes(w));
  const filteredLayouts = layouts.filter(({ component }) => matches(component));
  const filteredPrimitives = primitives.filter(({ component }) => matches(component));
  const renderSection = (title: string, children: ReactNode) => (
    <div className="flex flex-col gap-0.5">
      <div className="px-2 pt-1 text-xs font-medium text-muted-foreground">{title}</div>
      {children}
    </div>
  );

  return (
    <div className="flex flex-col gap-1.5 border-t border-border pt-3">
      <TreeHeader title="Components" open={open} onToggle={() => setOpen((v) => !v)} current={S.view === "components"} onOpen={() => openComponent()}
        count={<span aria-hidden className="font-normal text-muted-foreground tabular-nums">{index.components.length}</span>}>
        {index.components.length > 5 && (
          <IconButton name="search" label="Filter components" active={searching} align="right"
            onClick={() => { setSearching((v) => !v); if (searching) setFilter(""); else setOpen(true); }} />
        )}
      </TreeHeader>

      {open && searching && (
        <div className="px-1">
          <Input value={filter} placeholder="Filter…" aria-label="Filter components" className="h-7 text-xs"
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { setFilter(""); setSearching(false); } }} />
        </div>
      )}

      {open && filteredLayouts.length > 0 && renderSection("Layouts", filteredLayouts.map(({ component: c, depth }) => {
        const active = inComponents && (S.selectedComponentId === c.id || S.selectedComponentId === c.name);
        const meta = c.model ? specLabel(c.model.spec).split("/").pop() : "";
        return (
          <button key={c.id} type="button" aria-current={active || undefined}
            data-story='spec/components.md, "Story: Inspect a component and its stories"' data-quint="chooseComponent"
            style={{ paddingLeft: 8 + depth * 12 }}
            onClick={() => openComponent(c.id)}
            className={cn(focusRing, "flex items-center justify-between gap-2 rounded-md py-1 pr-2 text-left text-xs hover:bg-accent",
              active ? "bg-accent font-medium text-primary" : "text-foreground")}>
            <span className="truncate">{c.name}</span>
            {meta && <span aria-hidden className="font-mono text-xs text-muted-foreground">{meta}</span>}
          </button>
        );
      }))}

      {open && filteredPrimitives.length > 0 && renderSection("Primitives", filteredPrimitives.map(({ component: c, parts }) => {
        const active = inComponents && (S.selectedComponentId === c.id || S.selectedComponentId === c.name);
        const meta = parts > 0 ? `${parts}p` : String(c.stories.length);
        return (
          <button key={c.id} type="button" aria-current={active || undefined}
            data-story='spec/components.md, "Story: Inspect a component and its stories"' data-quint="chooseComponent"
            onClick={() => openComponent(c.id)}
            className={cn(focusRing, "flex items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent",
              active ? "bg-accent font-medium text-primary" : "text-foreground")}>
            <span className="truncate">{c.name}</span>
            <span aria-hidden className="text-xs text-muted-foreground tabular-nums">{meta}</span>
          </button>
        );
      }))}
    </div>
  );
}

function PrototypeTree() {
  const [open, setOpen] = useState(true);
  const files = S.prototypes?.files ?? [];
  const totalNotes = S.prototypes?.notes.length ?? 0;

  return (
    <div className="flex flex-col gap-1 border-t border-border pt-3">
      <TreeHeader title="Prototypes" open={open} onToggle={() => setOpen((v) => !v)} current={S.view === "prototypes"} onOpen={() => openPrototype()}
        count={totalNotes > 0 ? (
          <span aria-label={`${totalNotes} open notes`} className="font-normal text-muted-foreground tabular-nums">{totalNotes}</span>
        ) : files.length > 0 ? (
          <span aria-hidden className="font-normal text-muted-foreground tabular-nums">{files.length}</span>
        ) : null} />

      {open && files.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {files.map((item) => {
            const active = S.view === "prototypes" && (S.selectedProto ?? files[0]?.file) === item.file;
            const showFileSub = Boolean(item.title && item.title !== item.file);
            return (
              <li key={item.file}>
                <button
                  type="button"
                  title={showFileSub ? `${item.title} (${item.file})` : item.file}
                  aria-current={active || undefined}
                  onClick={() => openPrototype(item.file)}
                  className={cn(
                    focusRing,
                    "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent",
                    active ? "bg-accent font-medium text-primary" : "text-foreground",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{item.title || item.file}</span>
                  {item.openNotes > 0 && (
                    <span aria-label={`${item.openNotes} open notes`} className="flex-none text-xs text-muted-foreground tabular-nums">
                      {item.openNotes}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function Rail() {
  const fails = failures().bySpec;
  const [specsOpen, setSpecsOpen] = useState(true);
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const [over, setOver] = useState("");
  const create = () => {
    if (!name.trim()) return;
    newSpec(name.trim());
    setName("");
    setAdding(false);
  };
  const showNewSpec = adding || (!!S.snap && S.specs.length === 0);
  const verdict = railNameText((railNameValue(S.snap) as typeof S.snap)?.session.verdict ?? "");

  return (
    <aside aria-label="Specs" className="flex w-56 flex-none flex-col overflow-hidden border-r border-border bg-card max-md:w-48 max-sm:w-full max-sm:border-r-0 max-sm:border-b">
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto px-2.5 py-3">
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-1">
            <button type="button" aria-expanded={specsOpen} onClick={() => setSpecsOpen((v) => !v)}
              className={cn(focusRing, "flex flex-1 items-center gap-1 rounded-sm px-1 py-0.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground")}>
              <Icon name="chev" className={cn("size-3 transition-transform duration-fast", specsOpen && "rotate-90")} />
              <span>Specs</span>
            </button>
            <IconButton name="plus" label="New spec" align="right" onClick={() => { setSpecsOpen(true); setAdding((v) => !v); focusLater("[data-newspec]"); }} />
          </div>

          {!S.snap && <div className="flex flex-col gap-2 px-2"><Skeleton className="h-6" /><Skeleton className="h-6" /><Skeleton className="h-6" /></div>}

          {specsOpen && (
            <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
              {S.specs.map((spec) => {
                const review = reviewCount(spec.file);
                const storiesCount = spec.outline.stories.length;
                const rulesCount = spec.outline.stories.reduce((n, s) => n + s.rules.length, 0);
                const [mark, label]: [Mark, string] = isDirty(spec) ? ["dirty", "unpublished changes"]
                  : fails.has(spec.file) ? ["bad", "failing checks"]
                  : review ? ["review", `${review} to review`]
                  : verdict === "Green" ? ["ok", "all green"] : ["", ""];
                const depth = specLabel(spec.file).split("/").length - (spec.file === `${specDir()}/index.md` ? 1 : 0);
                const active = spec.file === S.sel && (railNameText(S.view) === "specs" || railNameText(S.view) === "states" || railNameText(S.view) === "split");
                const accepts = () => railNameText((railNameValue(dragging) as typeof dragging)?.kind ?? "") === "story" && !spec.deleted && find((railNameValue(dragging) as typeof dragging)!.uid)?.spec.file !== spec.file;
                return (
                  <li key={spec.file}>
                    <div style={{ paddingLeft: 8 + 10 * depth }}
                      onDragOver={(e) => { if (accepts()) { e.preventDefault(); setOver(spec.file); } }} onDragLeave={() => setOver("")}
                      onDrop={(e) => { e.preventDefault(); setOver(""); if (dragging) move(dragging.uid, { spec: spec.file }); }}
                      className={cn("group flex items-center gap-1.5 rounded-md border border-transparent pr-1 hover:bg-accent", active && "bg-accent", over === spec.file && "border-dashed border-primary")}>
                      <button type="button" title={`${spec.file} (${storiesCount} stories, ${rulesCount} rules)`} aria-current={active || undefined} onClick={() => select(spec.file, S.view === "states" || S.view === "split")}
                        className={cn(focusRing, "flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-left")}>
                        <Dot mark={mark} label={label} />
                        <span className={cn("flex-1 truncate font-mono text-xs", spec.deleted && "text-muted-foreground line-through")}>{specLabel(spec.file).split("/").pop()}</span>
                        {rulesCount > 0 && <span aria-hidden className="text-xs text-muted-foreground tabular-nums">{rulesCount}</span>}
                      </button>
                      <span className="opacity-0 transition-opacity duration-fast group-focus-within:opacity-100 group-hover:opacity-100">
                        {spec.deleted ? <IconButton name="undo" label={`Keep ${spec.file}`} align="right" onClick={() => deleteSpec(spec, false)} />
                          : <IconButton name="trash" label={`Delete ${spec.file}`} align="right" danger onClick={() => deleteSpec(spec, true)} />}
                      </span>
                    </div>
                    {S.view === "specs" && spec.file === S.sel && !spec.deleted && <StoryToc spec={spec} />}
                    {S.view === "states" && spec.file === S.sel && !spec.deleted && <StateToc spec={spec} />}
                  </li>
                );
              })}
            </ul>
          )}

          {showNewSpec && (
            <div className="mt-1 flex gap-1 px-1">
              <Input data-newspec value={name} placeholder="area/child" aria-label="Path of a new spec" className="h-8 font-mono text-xs"
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") create(); else if (e.key === "Escape") { setAdding(false); setName(""); } }} />
              <IconButton name="plus" label="Add spec" align="right" onClick={create} />
            </div>
          )}
        </div>

        {((S.prototypes?.files.length ?? 0) > 0 || S.view === "prototypes") && <PrototypeTree />}

        {S.components && <ComponentTree index={S.components} />}
      </div>

      <div className="flex flex-none flex-col gap-1 border-t border-border p-2.5">
        <button type="button" onClick={() => setCmdOpen(true)}
          className={cn(focusRing, "flex w-full items-center justify-between rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground")}>
          <span className="flex items-center gap-1.5"><Icon name="search" className="size-3.5" />Jump to…</span>
          <span className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs">⌘K</span>
        </button>
        <a href={DOCS} target="_blank" rel="noreferrer"
          className={cn(focusRing, "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground")}>
          <Icon name="external" className="size-3.5" />Docs
        </a>
      </div>
    </aside>
  );
}
