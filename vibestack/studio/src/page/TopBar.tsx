// The 48px Top Bar kept light so initial Studio paint never pulls in Radix dialogs or diff code.
import { Button, Spinner, cn, focusRing } from "@repo/ui";
import {
  S, can, dirtySpecs, failing, isDarkTheme, pipelineSteps, setDensity, setDrawer, setReviewOpen, setView, start,
  toggleRail, toggleTheme, type PipelineStep, type StageState, type StudioView,
} from "./studio.ts";
import { Icon, IconButton, Tooltip, type IconName } from "./text.tsx";

// eslint-disable-next-line no-control-regex
export function topBarNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function topBarNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const topBarNameValueIdFields = new Set(["state", "name", "view", "density", "job", "id", "kind", "source"])
const topBarNameValueSourceFields = new Set([])
export function topBarNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (topBarNameValueIdFields.has(field)) return topBarNameText(value)
    if (topBarNameValueSourceFields.has(field)) return topBarNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(topBarNameValue(item, depth + 1, seen, field))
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
      const clean = topBarNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (topBarNameValueIdFields.has(field) || topBarNameValueSourceFields.has(field)) ? field : clean
      const cleaned = topBarNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function topBarNameName(value: unknown): string {
  return typeof value === "string" ? topBarNameText(value) : ""
}

const PIPELINE_DOT: Record<Exclude<StageState, "running">, string> = {
  idle: "bg-border", todo: "bg-warn", active: "bg-primary", ok: "bg-ok", bad: "bg-destructive",
};
const PIPELINE_TEXT: Record<StageState, string> = {
  idle: "text-muted-foreground", todo: "text-warn", active: "text-primary font-medium",
  running: "text-primary font-medium", ok: "text-ok", bad: "text-destructive font-medium",
};

const MODES: { id: StudioView; label: string; icon: IconName; needsComponents?: boolean }[] = [
  { id: "specs", label: "Stories", icon: "stories" },
  { id: "states", label: "States", icon: "graph" },
  { id: "components", label: "Layout", icon: "layout", needsComponents: true },
  { id: "split", label: "Split", icon: "split", needsComponents: true },
  { id: "prototypes", label: "Prototypes", icon: "prototype" },
];

function pipelineHeadline(steps: PipelineStep[]): { text: string; state: StageState } {
  const running = steps.find((s) => topBarNameText(s.state) === "running");
  if (running) return { text: `${topBarNameText(running.name)}…`, state: "running" };
  const bad = steps.find((s) => topBarNameText(s.state) === "bad");
  if (bad) return { text: bad.label, state: "bad" };
  const active = steps.find((s) => topBarNameText(s.state) === "active");
  if (active) return { text: active.label, state: "active" };
  const todo = steps.find((s) => topBarNameText(s.state) === "todo" && s.count > 0);
  if (todo) return { text: todo.label, state: "todo" };
  const check = steps.find((s) => topBarNameText(s.name) === "Check");
  if (check !== undefined && topBarNameText(check.state) === "ok") return { text: "All green", state: "ok" };
  return { text: "In step", state: "idle" };
}

/** The 48px Top Bar: sidebar toggle, project switcher, active lens switcher, compact status stepper, and icon actions. */
export function TopBar({ onPublish, onDiscard }: { onPublish: () => void; onDiscard: () => void }) {
  const snap = S.snap;
  const dirty = dirtySpecs();
  const steps = pipelineSteps();
  const review = snap?.review.length ?? 0;
  const running = snap?.session.job && topBarNameText(snap.session.job) !== "Idle";
  const hasComponents = !!S.components;
  const dark = isDarkTheme();
  const activeProject = S.projects.find((p) => p.id === S.project)?.name ?? snap?.project.name ?? "Vibestack Studio";
  const blocking = failing(snap?.check?.results).length;
  const visibleModes = MODES.filter((m) => !m.needsComponents || hasComponents);
  const openProtoNotes = S.prototypes?.notes.length ?? 0;
  const headline = steps.length ? pipelineHeadline(steps) : undefined;
  const statusMark = blocking ? "bad" : snap?.session.waiting ? "review" : snap?.session.previewing ? "ok" : "";

  return (
    <header className="flex h-12 flex-none items-center justify-between gap-2 border-b border-border bg-card px-3">
      <div className="flex min-w-0 items-center gap-2">
        <IconButton
          name="sidebar"
          label={S.railCollapsed ? "Show sidebar" : "Hide sidebar"}
          shortcut="⌘\"
          align="left"
          active={!S.railCollapsed}
          onClick={toggleRail}
        />
        <div className="flex items-center gap-2">
          <span aria-hidden className="grid size-6 flex-none place-items-center rounded-sm bg-primary text-xs font-bold text-primary-foreground">S</span>
          {S.projects.length > 1 ? (
            <select aria-label="Project" value={S.project}
              onChange={(e) => { location.search = `?project=${encodeURIComponent(e.target.value)}`; }}
              className={cn(focusRing, "max-w-36 truncate rounded-md border border-transparent bg-transparent py-1 pr-2 text-sm font-semibold text-foreground hover:bg-accent")}>
              {S.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          ) : (
            <span className="max-w-36 truncate text-sm font-semibold">{activeProject}</span>
          )}
        </div>
        <span aria-hidden className="h-4 w-px bg-border" />
        <div role="tablist" aria-label="Workspace mode" className="flex items-center gap-0.5 rounded-md bg-muted p-0.5">
          {visibleModes.map((m) => {
            const active = topBarNameText(S.view) === m.id;
            return (
              <button key={m.id} type="button" role="tab" aria-selected={active}
                onClick={() => setView(m.id)}
                className={cn(focusRing, "flex items-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium transition-colors duration-fast",
                  active ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground")}>
                <Icon name={m.icon} className="size-3.5" />
                <span>{m.label}</span>
                {topBarNameText(m.id) === "prototypes" && openProtoNotes > 0 && (
                  <span className="text-muted-foreground tabular-nums">{openProtoNotes}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {steps.length > 0 && headline && (
        <Tooltip label={steps.map((st) => `${st.name}: ${st.label}`).join(" · ")}>
          <button type="button" aria-label="Session pipeline" aria-expanded={S.drawer} onClick={() => setDrawer(!S.drawer)}
            className={cn(focusRing, "hidden items-center gap-2 rounded-full border border-border/70 bg-background/60 px-2.5 py-1 text-xs transition-colors duration-fast hover:bg-accent lg:flex")}>
            <span aria-hidden className="flex items-center gap-1">
              {steps.map((st) => (
                st.state === "running"
                  ? <Spinner key={st.name} size="sm" label={`${st.name}: running`} className="size-2.5 text-primary" />
                  : <span key={st.name} className={cn("size-1.5 rounded-full transition-colors duration-fast", PIPELINE_DOT[st.state])} />
              ))}
            </span>
            <span className={cn("text-xs", PIPELINE_TEXT[headline.state])}>{headline.text}</span>
          </button>
        </Tooltip>
      )}

      <div className="flex flex-none items-center gap-1">
        {topBarNameText(S.view) === "specs" && (
          <IconButton
            name="code"
            label={topBarNameText(S.density) === "quint" ? "Hide Quint blocks (Prose only)" : "Show Quint blocks"}
            active={topBarNameText(S.density) === "quint"}
            onClick={() => setDensity(topBarNameText(S.density) === "quint" ? "prose" : "quint")}
          />
        )}
        <IconButton name={dark ? "sun" : "moon"} label={dark ? "Switch to light theme" : "Switch to dark theme"} onClick={toggleTheme} />
        <Tooltip label={snap?.session.job !== undefined && topBarNameText(snap.session.job) === "Checking" ? "Checking…" : "Run check"}>
          <Button data-story='spec/index.md, "Story: Check"' data-quint="check" variant="ghost" size="icon" aria-label="Run check" disabled={!can({ type: "check" })}
            className="size-7 text-muted-foreground hover:text-foreground" onClick={() => start("check")}>
            {snap?.session.job !== undefined && topBarNameText(snap.session.job) === "Checking" ? <Spinner size="sm" label="Checking" className="size-3.5 text-primary" /> : <Icon name="play" className="size-3.5" />}
          </Button>
        </Tooltip>
        <Tooltip label={snap?.app.script ? "App & activity" : "Build & activity"} align={dirty.length === 0 && review === 0 ? "right" : "center"}>
          <Button variant={S.drawer ? "secondary" : "ghost"} size="icon" aria-label={snap?.app.script ? "App" : "Build"} aria-expanded={S.drawer}
            className={cn("relative size-7 text-muted-foreground hover:text-foreground", S.drawer && "text-primary")}
            onClick={() => setDrawer(!S.drawer)}>
            {running ? <Spinner size="sm" label="Job running" className="size-3.5 text-primary" /> : <Icon name="activity" className="size-3.5" />}
            {!running && statusMark && (
              <span aria-hidden className={cn("absolute top-1 right-1 size-1.5 rounded-full", statusMark === "bad" ? "bg-destructive" : statusMark === "review" ? "bg-warn" : "bg-ok")} />
            )}
          </Button>
        </Tooltip>
        {can({ type: "discard" }) && (
          <IconButton data-story='spec/index.md, "Story: Edit, then publish"' data-quint="canDiscard" name="undo" label="Discard changes" danger onClick={onDiscard} />
        )}
        {review > 0 && (
          <Button variant="outline" size="sm" className="h-7 border-warn px-2 text-xs text-warn hover:bg-warn/10 hover:text-warn" onClick={() => setReviewOpen(true)}>
            <Icon name="check" className="size-3.5" />Review {review}
          </Button>
        )}
        {dirty.length > 0 ? (
          <Tooltip label="Publish changes" shortcut="⌘S" align="right">
            <Button data-story='spec/index.md, "Story: Edit, then publish"' data-quint="canPublish" variant="primary" size="sm" className="h-7 px-2.5 text-xs" disabled={!can({ type: "publish", changes: 0 })} onClick={onPublish}>
              <Icon name="check" className="size-3.5" />Publish {dirty.length}
            </Button>
          </Tooltip>
        ) : (
          <IconButton name="check" label="Publish" shortcut="⌘S" align="right" disabled onClick={onPublish} />
        )}
      </div>
    </header>
  );
}
