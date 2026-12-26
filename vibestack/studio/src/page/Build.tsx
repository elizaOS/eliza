// Where the project stands, and what can be done about it now: top pipeline bar, activity drawer, command palette,
// and publish/review dialogs. Every control is offered exactly when the session allows its event (spec/index.md).
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, Button, Dialog, DialogClose, DialogContent, DialogTitle, Input, Skeleton, Spinner, cn, focusRing } from "@repo/ui";
import { headingsAreSound } from "../../gen/outline.ts";
import { SIGN, edits, nodesOfOutline } from "../markdown.ts";
import type { DeviceCommand, DeviceView, QrCode as QrModules } from "../device.ts";
import type { JobView } from "../project.ts";
import { formatAppCommand } from "./projectView.ts";
import {
  S, can, dirtySpecs, discard, failing, findDevice, graphOf, locate, openComponent, openPrototype, openStateFocus, pipelineSteps, publish,
  publishedText, redraw, reveal, select, setCmdOpen, setDrawer, setReviewOpen, specLabel, stagesOf, start, studioVersion, toast,
  type StageMark, type StageState,
} from "./studio.ts";
import { Code, Dot, Icon, IconButton, Markdown, Quint, Tooltip, type StoryBinding } from "./text.tsx";

// eslint-disable-next-line no-control-regex
export function buildNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function buildNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const buildNameValueIdFields = new Set(["status", "state", "mark", "action", "kind", "device", "source"])
const buildNameValueSourceFields = new Set([])
export function buildNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (buildNameValueIdFields.has(field)) return buildNameText(value)
    if (buildNameValueSourceFields.has(field)) return buildNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(buildNameValue(item, depth + 1, seen, field))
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
      const clean = buildNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (buildNameValueIdFields.has(field) || buildNameValueSourceFields.has(field)) ? field : clean
      const cleaned = buildNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function buildNameName(value: unknown): string {
  return typeof value === "string" ? buildNameText(value) : ""
}

const elapsed = (job: JobView, now: number) => { const s = Math.round(((job.finished ?? now) - job.started) / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };
/** A running job's time, ticking. */
function Elapsed({ job: rawJob }: { job: JobView }) {
  const job = buildNameValue(rawJob) as JobView;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (job.status !== "running") return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [job.status]);
  return <span className="text-xs text-muted-foreground tabular-nums">{elapsed(job, now)}</span>;
}

const NODE: Record<Exclude<StageState, "running">, string> = {
  idle: "border-border", todo: "border-warn text-warn", active: "border-primary bg-primary text-primary-foreground",
  ok: "border-ok bg-ok text-card", bad: "border-destructive bg-destructive text-card",
};

const Stage = ({ name, state: rawState, mark, label }: { name: string; state: StageState; mark: string | number; label: string }) => { const state = buildNameText(rawState) as StageState; return (
  <div className="relative flex flex-col items-center gap-1.5 text-xs text-muted-foreground">
    {state === "running" ? <Spinner label={`${name}: running`} className="rounded-full bg-card text-primary" />
      : <div role="img" aria-label={`${name}: ${label}`} title={label} className={cn("grid size-6 place-items-center rounded-full border-2 bg-card text-xs font-bold tabular-nums", NODE[state])}>{mark}</div>}
    {name}
  </div>
); };

const MARK: Record<Exclude<StageMark, "running">, [string, string]> = { passed: ["✓", "text-ok"], failed: ["✗", "text-destructive"], skipped: ["–", "text-muted-foreground"], "": ["·", "text-muted-foreground"] };
/** The stages of the last check, or the one running, as one row of marks. */
const Stages = ({ running }: { running: boolean }) => (
  <ol aria-label="Stages" className="m-0 flex list-none flex-wrap gap-x-2.5 gap-y-1 p-0 text-xs text-muted-foreground">
    {stagesOf((buildNameValue(S.snap) as typeof S.snap)?.check?.results ?? [], running).map(({ stage, mark: rawMark, simulated }) => { const mark = buildNameText(rawMark) as typeof rawMark;
      const label = `${stage}: ${mark || "not run"}${simulated ? `, ${simulated} obligations simulated only` : ""}`;
      return (
        <li key={stage} title={label} aria-label={label} className="flex items-center gap-1">
          {mark === "running" ? <Spinner size="sm" label={`${stage}: running`} className="size-3 text-primary" /> : <span aria-hidden className={cn("font-mono font-semibold", MARK[mark][1])}>{MARK[mark][0]}</span>}
          {stage}{simulated > 0 && <span className="text-warn tabular-nums">{simulated}</span>}
        </li>
      );
    })}
  </ol>
);

/** `text` drawn as the QR code `qr` the server made of it, its dark modules dark in either theme. */
function QrCode({ text, qr }: { text: string; qr: QrModules }) {
  return (
    <svg role="img" aria-label={`QR code for ${text}`} viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" className="size-28 flex-none rounded-md bg-background text-foreground dark:invert">
      <path d={qr.modules} fill="currentColor" />
    </svg>
  );
}

const DEVICE_NAMES: Record<DeviceCommand["device"], string> = { phone: "Phone on this Wi-Fi", ios: "iOS Simulator", android: "Android emulator" };

/** Where a phone, simulator or emulator opens the app: its address on the network, or the commands that serve it there. */
function Devices({ device: rawDevice }: { device: DeviceView }) {
  const device = buildNameValue(rawDevice) as DeviceView;
  const copy = (command: string) => { navigator.clipboard.writeText(command).then(() => toast("Command copied"), () => toast("Could not copy")); };
  if (!device.network && device.commands.length === 0) return null;
  return (
    <div role="group" aria-label="On a device" className="flex flex-col gap-2">
      {device.network && (
        <div className="flex items-center gap-3">
          <QrCode text={device.network.urls[0]} qr={device.network.qr} />
          <div className="flex min-w-0 flex-col gap-1.5">
            {device.network.urls.map((url) => <a key={url} href={url} target="_blank" rel="noreferrer" className="font-mono text-xs break-all text-foreground hover:underline">{url}</a>)}
            <span className="text-xs text-warn">{device.network.warning}</span>
          </div>
        </div>
      )}
      {device.commands.map(({ device: on, command }) => (
        <div key={on} className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{DEVICE_NAMES[on]}</span>
          <div className="flex items-center gap-1">
            <code className="flex-1 rounded-md bg-muted px-2 py-1 font-mono text-xs break-words">{command}</code>
            <IconButton name="copy" label={`Copy ${command}`} align="right" onClick={() => copy(command)} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Line diff (../markdown.ts, `edits`), with three lines of context around each change. */
function diff(a: string, b: string) {
  const ops = edits(a.split("\n"), b.split("\n"));
  const near = ops.map((_, k) => ops.slice(Math.max(0, k - 3), k + 4).some(({ op }) => op !== " "));
  return ops.flatMap(({ op, item, at }, k) => near[k] ? [<div key={at} className={cn("px-2.5 whitespace-pre-wrap", op === "+" && "bg-ok/15", op === "-" && "bg-destructive/15")}>{`${op} ${item}`}</div>]
    : near[k - 1] || k === 0 ? [<div key={at} className="bg-muted px-2.5 text-muted-foreground">…</div>] : []);
}

/** A question before acting: what will happen, a way out, and the one action. `wide` for what needs reading. */
export function Ask({ open, onOpenChange, title, action, disabled = false, wide = false, onConfirm, children, ...binding }:
  StoryBinding & { open: boolean; onOpenChange: (open: boolean) => void; title: string; action?: ReactNode; disabled?: boolean; wide?: boolean; onConfirm: () => void; children?: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("max-h-[86vh] gap-0 p-0", wide && "max-w-230")}>
        <DialogTitle className="px-6 py-4 pr-12 leading-normal">{title}</DialogTitle>
        {children ? <div className="flex flex-col gap-4 overflow-auto border-t border-border px-6 py-4">{children}</div> : null}
        <div className="flex justify-end gap-2 border-t border-border px-6 py-3">
          <DialogClose asChild><Button variant="outline">{action ? "Cancel" : "Close"}</Button></DialogClose>
          {action ? <Button {...binding} disabled={disabled} onClick={() => { onOpenChange(false); onConfirm(); }}>{action}</Button> : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What publishing writes: each changed spec's diff. Refused while a spec has a heading that is empty or not unique. */
export function PublishDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  if (!open) return null;
  const dirty = dirtySpecs();
  const diffs = dirty.map((spec) => ({
    file: spec.file,
    header: spec.deleted ? `${spec.file} (deleted)` : spec.orig === null ? `${spec.file} (new)` : spec.file,
    rows: spec.deleted ? null : diff(spec.orig ?? "", publishedText(spec)!),
  }));
  const unsound = dirty.filter((s) => !s.deleted && !headingsAreSound(s.outline)).map((s) => s.file);
  return (
    <Ask data-story='spec/index.md, "Story: Edit, then publish"' data-quint="publish" wide open={open} onOpenChange={onOpenChange} title={`Publish ${dirty.length === 1 ? dirty[0].file : `${dirty.length} specs`}`}
      action={<><Icon name="check" />Publish</>} disabled={unsound.length > 0} onConfirm={() => void publish()}>
      {unsound.length > 0 && <Alert data-story='spec/outline.md, "Story: Publish only what reads as a spec"' data-quint="headingsAreSound" variant="destructive">{unsound.join(", ")}</Alert>}
      {diffs.map((entry) => (
        <div key={entry.file} className="overflow-auto rounded-md border border-border font-mono text-xs leading-normal">
          <div className="border-b border-border bg-muted px-2.5 py-1.5 font-semibold">{entry.header}</div>
          {entry.rows}
        </div>
      ))}
    </Ask>
  );
}

/** Everything a sign-off records, to read before it does, or that the next check records where the project needs no sign-off (spec/index.md, "Story: Sign off"). */
export function ReviewDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  if (!open) return null;
  const review = (buildNameValue(S.snap) as typeof S.snap)?.review ?? [];
  const signOff = (buildNameValue(S.snap) as typeof S.snap)?.signOff;
  return (
    <Ask data-story='spec/index.md, "Story: Sign off"' data-quint="signOff" wide open={open} onOpenChange={onOpenChange} title={`${signOff ? "Sign off" : "Review"} ${review.length}`}
      action={signOff ? <><Icon name="check" />Sign off</> : undefined} disabled={!can({ type: "signOff" })} onConfirm={() => start("accept")}>
      {review.map((r) => (
        <section key={r.where} aria-label={r.where} className="flex flex-col gap-2">
          <h3 className="font-semibold">{r.where.replace(/^.*  (## )?/, "")} <span className="font-normal text-warn">{r.status}</span></h3>
          {r.prose && <Markdown text={r.prose} file={r.file ?? ""} className="text-muted-foreground" />}
          {r.quint && <Quint code={r.quint} />}
        </section>
      ))}
    </Ask>
  );
}

/** On-demand right Activity Drawer holding Build, Sync, Check stages, App controls, and live Job logs. */
export function BuildDrawer() {
  const logRef = useRef<HTMLPreElement>(null);
  const snap = buildNameValue(S.snap) as typeof S.snap;
  const job = snap
    ? [snap.jobs.agent, snap.jobs.accept, snap.jobs.build].filter((j): j is JobView => !!j).sort((a, b) => b.started - a.started)[0]
    : undefined;
  const drawer = S.drawer;
  const logLength = job?.log.length ?? 0;
  useEffect(() => {
    if (drawer && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [drawer, logLength, job?.started]);
  if (!drawer) return null;
  if (!snap) {
    return (
      <aside aria-label="Build" className="fixed top-12 right-0 bottom-0 z-30 flex w-90 max-w-[92vw] flex-col gap-4 border-l border-border bg-card p-4 shadow-lg">
        <Skeleton className="h-10" /><Skeleton className="h-9 w-1/2" /><Skeleton className="h-24" />
      </aside>
    );
  }
  const { job: running } = snap.session;
  const { jobs, check, manifest } = snap;
  const blocking = failing(check?.results);
  const review = snap.review.length;
  const steps = pipelineSteps();
  const copyPrompt = () => { navigator.clipboard.writeText(snap.prompt).then(() => toast("Sync prompt copied"), () => toast("Could not copy")); };
  const appUrl = (snap.session.previewing ? snap.app.url : undefined) ?? S.device?.local ?? S.device?.network?.urls[0];
  const elsewhere = !snap.session.previewing && appUrl !== undefined;

  return (
    <aside aria-label="Build" className="fixed top-12 right-0 bottom-0 z-30 flex w-90 max-w-[92vw] flex-col gap-5 overflow-auto border-l border-border bg-card p-4 shadow-lg">
      <div className="flex items-center justify-between border-b border-border pb-2.5">
        <span className="text-sm font-semibold">Activity</span>
        <IconButton name="close" label="Close activity drawer" onClick={() => setDrawer(false)} />
      </div>

      <div aria-label="Where the project stands" className="relative grid grid-cols-5 before:absolute before:inset-x-[10%] before:top-2.75 before:h-0.5 before:bg-border">
        {steps.map((st) => <Stage key={st.name} name={st.name} state={st.state} mark={st.count || ""} label={st.label} />)}
      </div>

      {manifest && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-muted-foreground">Waiting for sync</span>
            <Button data-story='spec/index.md, "Story: Sync with an agent"' data-quint="markSynced" variant="outline" size="sm" disabled={!can({ type: "markSynced" })} onClick={() => start("synced")}><Icon name="check" />Mark synced</Button>
          </div>
          <ul className="m-0 flex max-h-52 list-none flex-col gap-1 overflow-auto rounded-md border border-border bg-background p-2 text-sm">
            {manifest.changes.map((c) => (
              <li key={`${c.spec} ${c.action} ${c.kind} ${c.key}`} className="grid grid-cols-[14px_1fr] gap-1.5">
                <span aria-label={c.action} className={cn("font-mono font-semibold", c.action === "added" ? "text-ok" : c.action === "deleted" ? "text-destructive" : "text-warn")}>{SIGN[c.action]}</span>
                <span>{c.kind === "spec" ? c.key : c.key.replace(/^## /, "").replace(/^Story: /, "")}
                  {c.what.length > 0 && <div className="text-xs text-muted-foreground">{c.what.join(" · ")}</div>}</span>
              </li>
            ))}
          </ul>
          {manifest.regenerate.length > 0 && <div className="text-xs text-muted-foreground">↻ {manifest.regenerate.map((r) => r.gen).join(", ")}</div>}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted-foreground">Sync agents</span>
          <IconButton name="copy" label="Copy sync prompt" align="right" onClick={copyPrompt} />
        </div>
        {snap.agents.map((a) => (
          <div key={a.id} className="flex items-center gap-1.5">
            <span className="flex-1 text-sm font-medium">{a.label}</span>
            <IconButton data-story='spec/index.md, "Story: Sync with an agent"' data-quint="sync" name="play" label={a.available ? `Run ${a.label}` : `${a.label} is not installed`} disabled={!a.available || !can({ type: "sync" })} align="right" onClick={() => start("agent", { agent: a.id })} />
            {a.link && (
              <Tooltip label={`Open ${a.label}`} align="right">
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground" asChild>
                  <a href={a.link} aria-label={`Open ${a.label}`}><Icon name="open" className="size-3.5" /></a>
                </Button>
              </Tooltip>
            )}
          </div>
        ))}
      </div>

      {(snap.app.script || snap.app.buildable) && (
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <div className="flex items-center gap-1.5">
            <Dot mark={snap.session.previewing || elsewhere ? "ok" : ""} label={snap.session.previewing ? "running" : elsewhere ? "running outside Studio" : "stopped"} />
            <span className="flex-1 truncate text-sm font-semibold">App {snap.app.script && <span className="font-mono text-xs font-normal text-muted-foreground">{formatAppCommand(snap.app.script)}</span>}</span>
            {appUrl && (
              <Tooltip label="Open app in browser" align="right">
                <Button variant="ghost" size="icon" className="size-7 text-muted-foreground hover:text-foreground" asChild>
                  <a href={appUrl} target="_blank" rel="noreferrer" aria-label="Open app"><Icon name="open" className="size-3.5" /></a>
                </Button>
              </Tooltip>
            )}
            <IconButton name="refresh" label="Look for the app on this computer again" align="right" onClick={findDevice} />
            {snap.app.buildable && <IconButton data-story='spec/index.md, "Story: Build the app"' data-quint="build" name="check" label="Build app" disabled={!can({ type: "build" })} align="right" onClick={() => start("build")} />}
            {snap.app.script && can({ type: "preview" }) && <IconButton data-story='spec/index.md, "Story: Preview the app"' data-quint="preview" name="play" label="Start app" align="right" onClick={() => start("app", { start: true })} />}
            {can({ type: "endPreview" }) && <IconButton data-story='spec/index.md, "Story: Preview the app"' data-quint="endPreview" name="stop" label="Stop app" align="right" onClick={() => start("app", { start: false })} />}
          </div>
          {S.device && <Devices device={S.device} />}
          {snap.app.log.length > 0 && <Code className="max-h-40">{snap.app.log.slice(-40).join("\n")}</Code>}
        </div>
      )}

      {job && (
        <div className="overflow-hidden rounded-lg border border-border">
          <div className="flex items-center gap-2 border-b border-border py-1.5 pr-2 pl-3 text-sm">
            <Dot mark={job.status === "running" ? "dirty" : job.status === "passed" ? "ok" : "bad"} label={job.status} />
            <span className="flex-1 font-semibold">{job.label}</span>
            <Elapsed job={job} />
            {job.status === "running" && can({ type: "stop" }) && <IconButton data-story='spec/index.md, "Story: Check"' data-quint="stop" name="stop" label="Stop" onClick={() => start("stop")} />}
          </div>
          <pre ref={logRef} className="m-0 max-h-64 overflow-auto bg-muted px-3 py-2 font-mono text-xs leading-normal break-words whitespace-pre-wrap">{job.log.join("\n") || "…"}</pre>
        </div>
      )}

      <div className="flex flex-col gap-2 border-t border-border pt-4">
        <span className="text-xs font-medium text-muted-foreground">Check</span>
        {check && (
          <div className="flex items-start gap-2">
            <div className="flex-1"><Stages running={running === "Checking"} /></div>
            {jobs.check && <Elapsed job={jobs.check} />}
            {running === "Checking" && <IconButton data-story='spec/index.md, "Story: Check"' data-quint="stop" name="stop" label="Stop" onClick={() => start("stop")} />}
          </div>
        )}
        {jobs.check?.status === "failed" && !check?.finished && (
          <details open className="text-xs"><summary className="cursor-pointer text-destructive">The check did not finish</summary><Code className="mt-1 max-h-65">{jobs.check.log.join("\n")}</Code></details>
        )}
        {check?.next && <div className="text-sm">{check.next}</div>}
        {blocking.map((r, idx) => {
          const at = locate(r);
          const key = `${r.stage} ${r.where ?? ""} ${r.summary} ${idx}`;
          return at ? <Button key={key} variant="ghost" size="sm" className="h-auto justify-start py-1 text-left text-xs whitespace-normal text-destructive" onClick={() => { setDrawer(false); reveal(at.file, at.key); }}>{r.stage}: {r.summary}</Button>
            : <details key={key} className="text-xs"><summary className="cursor-pointer text-destructive">{r.stage}: {r.summary}</summary>{r.detail && <Code className="mt-1 max-h-65">{r.detail}</Code>}</details>;
        })}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button data-story='spec/index.md, "Story: Check"' data-quint="check" variant="outline" size="sm" disabled={!can({ type: "check" })} onClick={() => start("check")}><Icon name="play" />Run check</Button>
          <Button variant="outline" size="sm" disabled={!review} onClick={() => setReviewOpen(true)}><Icon name="check" />Review</Button>
          {check?.finished !== undefined && <span className="text-xs text-muted-foreground">{new Date(check.finished).toLocaleTimeString()}</span>}
        </div>
      </div>
    </aside>
  );
}

interface PaletteItem { id: string; kind: string; title: string; detail: string; run: () => void }

function paletteItems(_ver: number): PaletteItem[] {
  const out: PaletteItem[] = [];
  for (const spec of S.specs) {
    if (spec.deleted) continue;
    const label = specLabel(spec.file);
    out.push({ id: `spec:${spec.file}`, kind: "Spec", title: spec.outline.title || label, detail: spec.file, run: () => select(spec.file) });
    for (const node of nodesOfOutline(spec.file, spec.outline)) {
      const title = (node.rule ?? node.story).title.trim();
      if (!title) continue;
      out.push({
        id: `node:${node.id}`,
        kind: node.rule ? "Rule" : "Story",
        title,
        detail: label,
        run: () => reveal(spec.file, node.key),
      });
    }
    const graph = graphOf(spec.file);
    if (graph) {
      for (const n of graph.nodes) {
        out.push({ id: `state:${spec.file}:${n.id}`, kind: "State", title: n.label, detail: label, run: () => openStateFocus(spec.file, { node: n.id }) });
      }
      const seenEdges = new Set<string>();
      for (const e of graph.edges) {
        if (seenEdges.has(e.name)) continue;
        seenEdges.add(e.name);
        out.push({ id: `edge:${spec.file}:${e.id}`, kind: "Transition", title: e.name, detail: `${e.from} → ${e.to}`, run: () => openStateFocus(spec.file, { edge: e.name }) });
      }
    }
  }
  for (const c of S.components?.components ?? []) {
    out.push({ id: `comp:${c.id}`, kind: "Component", title: c.name, detail: c.model?.spec ?? c.package, run: () => openComponent(c.id) });
  }
  for (const proto of S.prototypes?.files ?? []) {
    out.push({
      id: `proto:${proto.file}`,
      kind: "Prototype",
      title: proto.title || proto.file,
      detail: proto.file,
      run: () => openPrototype(proto.file),
    });
  }
  for (const note of S.prototypes?.notes ?? []) {
    out.push({
      id: `protonote:${note.id}`,
      kind: "Note",
      title: note.note,
      detail: note.file,
      run: () => openPrototype(note.file, note.id),
    });
  }
  return out;
}

/** ⌘K Jump Palette across specs, stories, rules, states, transitions, and components. */
export function CommandPalette() {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listboxId = useId();
  const ver = studioVersion();
  const open = S.cmdOpen;
  const allItems = useMemo(() => (open ? paletteItems(ver) : []), [open, ver]);
  if (!open) return null;
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const items = allItems.filter((item) => words.every((w) => `${item.kind} ${item.title} ${item.detail}`.toLowerCase().includes(w))).slice(0, 30);
  const active = Math.min(cursor, Math.max(0, items.length - 1));
  const activeOptionId = items[active] ? `${listboxId}-${active}` : undefined;
  const close = () => { setQuery(""); setCursor(0); setCmdOpen(false); };
  const pick = (item: PaletteItem | undefined) => { if (!item) return; close(); item.run(); };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) close(); }}>
      <DialogContent className="max-w-140 gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">Jump to</DialogTitle>
        <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <Icon name="search" className="text-muted-foreground" />
          <Input autoFocus value={query} role="combobox" aria-expanded={true} aria-controls={listboxId} aria-activedescendant={activeOptionId} aria-label="Jump to spec, story, rule, state, component, or prototype" placeholder="Jump to spec, story, rule, state, component, or prototype…"
            className="h-8 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
            onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(c + 1, Math.max(0, items.length - 1))); }
              else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
              else if (e.key === "Enter") { e.preventDefault(); pick(items[active]); }
            }} />
        </div>
        <ul id={listboxId} role="listbox" aria-label="Matches" className="m-0 max-h-80 list-none overflow-auto p-1.5">
          {items.length === 0 ? <li className="px-3 py-6 text-center text-sm text-muted-foreground">No matches</li>
            : items.map((item, idx) => (
              <li key={item.id} id={`${listboxId}-${idx}`} role="option" aria-selected={idx === active}>
                <button type="button" onClick={() => pick(item)} onMouseEnter={() => setCursor(idx)}
                  className={cn(focusRing, "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm", idx === active ? "bg-accent text-accent-foreground" : "hover:bg-accent/50")}>
                  <span className="w-18 flex-none font-mono text-xs text-muted-foreground">{item.kind}</span>
                  <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
                  <span className="max-w-36 truncate font-mono text-xs text-muted-foreground">{item.detail}</span>
                </button>
              </li>
            ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-loaded overlay bundle: Activity Drawer, Command Palette, and Publish/Review/Confirm Dialogs. */
export function BuildOverlays({
  publishing,
  setPublishing,
  discarding,
  setDiscarding,
}: {
  publishing: boolean;
  setPublishing: (open: boolean) => void;
  discarding: boolean;
  setDiscarding: (open: boolean) => void;
}) {
  const dirty = discarding ? dirtySpecs() : [];
  return (
    <>
      <BuildDrawer />
      <CommandPalette />
      <PublishDialog open={publishing} onOpenChange={setPublishing} />
      <ReviewDialog open={S.reviewOpen} onOpenChange={setReviewOpen} />
      {discarding && (
        <Ask data-story='spec/index.md, "Story: Edit, then publish"' data-quint="discard" open onOpenChange={setDiscarding} title={`Discard changes to ${dirty.map((s) => s.file).join(", ")}`} action="Discard" onConfirm={discard} />
      )}
      {S.overwrite.length > 0 && (
        <Ask data-story='spec/index.md, "Story: Edit, then publish"' data-quint="publish" open onOpenChange={(nextOpen) => { if (!nextOpen) { S.overwrite = []; redraw(); } }} title={`${S.overwrite.join(", ")} changed on disk`} action="Overwrite" onConfirm={() => void publish(true)} />
      )}
    </>
  );
}
