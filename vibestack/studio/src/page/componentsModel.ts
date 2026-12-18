// Non-component helpers, hooks, and the component catalog ManagedRuntime split out of Components.tsx for React Fast Refresh.
import { useEffect, useRef, useState } from "react";
import { ManagedRuntime } from "effect";
import { machine } from "../../gen/components.effect.vibe";
import type { RuleRole, SimResult } from "../graph.ts";
import type { Component, ComponentIndex, Story } from "../../../stories/emit.ts";
import { cachedPreview, clip, fetchPreview, postSim, toast, type PreviewHostInfo } from "./studio.ts";

export type Arg = string | number | boolean;
export type PreviewInfo = PreviewHostInfo;
export interface Hierarchy {
  byId: Map<string, Component>;
  byName: Map<string, Component>;
  parentOf: Map<string, Component>;
  partsOf: Map<string, Component[]>;
}
export interface LayoutRow { component: Component; depth: number }

export const ROLE_GLYPH_META: Record<RuleRole, { symbol: string; title: string; color: string }> = {
  transition: { symbol: "→", title: "Transition", color: "text-primary" },
  always: { symbol: "∀", title: "Invariant (always)", color: "text-info" },
  step: { symbol: "⊢", title: "Step rule", color: "text-warn" },
  sometimes: { symbol: "⚑", title: "Reachability goal (sometimes)", color: "text-ok" },
  leadsTo: { symbol: "↝", title: "Liveness (leadsTo)", color: "text-warn" },
  law: { symbol: "≡", title: "Law", color: "text-info" },
  refines: { symbol: "≡", title: "Refinement", color: "text-info" },
  domain: { symbol: "◇", title: "Domain definition", color: "text-muted-foreground" },
  helper: { symbol: "◇", title: "Helper / view", color: "text-muted-foreground" },
};

export const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);

export function transitionNameFromGuard(symbol: string): string {
  const m = /^can([A-Z]\w*)$/.exec(symbol);
  return m ? m[1][0].toLowerCase() + m[1].slice(1) : symbol;
}

export function formatStateValue(value: unknown, compact = false): string {
  if (value === null || value === undefined) return compact ? "" : String(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string") return compact ? value : clip(value, 25);
  if (Array.isArray(value)) return compact ? `[${value.length}]` : `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (typeof value === "object") return compact ? `{${Object.keys(value).length}}` : "{…}";
  return "";
}

export function splitComponents(index: ComponentIndex) {
  const byName = new Map<string, Component>();
  for (const c of index.components) if (!byName.has(c.name)) byName.set(c.name, c);
  const isLayout = (c: Component) => !c.part && (Boolean(c.model) || [...new Set(c.children ?? [])].filter((ch) => byName.has(ch)).length >= 2);
  const layoutCandidates = index.components.filter(isLayout);
  const childNames = new Set<string>();
  for (const c of layoutCandidates) for (const ch of c.children ?? []) {
    const child = byName.get(ch);
    if (child && isLayout(child)) childNames.add(ch);
  }

  const layoutRoots = layoutCandidates.filter((c) => !childNames.has(c.name));
  const placed = new Set<string>();
  const layouts: LayoutRow[] = [];
  const visit = (comp: Component, depth: number) => {
    if (placed.has(comp.id) || depth > 3) return;
    placed.add(comp.id);
    layouts.push({ component: comp, depth });
    for (const chName of comp.children ?? []) {
      const child = byName.get(chName);
      if (child && isLayout(child)) visit(child, depth + 1);
    }
  };
  for (const root of layoutRoots) visit(root, 0);
  for (const c of layoutCandidates) if (!placed.has(c.id)) visit(c, 0);

  const partCounts = new Map<string, number>();
  for (const c of index.components) if (c.part) partCounts.set(c.part, (partCounts.get(c.part) ?? 0) + 1);
  const primitives = index.components
    .filter((c) => !c.part && !placed.has(c.id))
    .map((c) => ({ component: c, parts: partCounts.get(c.name) ?? 0 }));
  return { layouts, primitives };
}

const createCatalogRuntime = () => ManagedRuntime.make(machine());
type CatalogRuntime = ReturnType<typeof createCatalogRuntime>;

let catalogRuntime: CatalogRuntime | undefined;

/** Which component and story the view shows, lazily created on first Components view mount. */
export function getCatalog(): CatalogRuntime {
  return (catalogRuntime ??= createCatalogRuntime());
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (catalogRuntime) {
      void catalogRuntime.dispose();
      catalogRuntime = undefined;
    }
  });
}

function isLayoutContainer(component: Component, byName: Map<string, Component>): boolean {
  if (component.model) return true;
  const cataloguedChildren = [...new Set(component.children ?? [])].filter((ch) => byName.has(ch));
  return cataloguedChildren.length >= 2;
}

export function buildHierarchy(index: ComponentIndex): Hierarchy {
  const byId = new Map<string, Component>();
  const byName = new Map<string, Component>();
  const parentOf = new Map<string, Component>();
  const partsOf = new Map<string, Component[]>();
  for (const c of index.components) {
    byId.set(c.id, c);
    if (!byName.has(c.name)) byName.set(c.name, c);
    if (c.part) {
      const list = partsOf.get(c.part) ?? [];
      list.push(c);
      partsOf.set(c.part, list);
    }
  }
  for (const c of index.components) {
    if (!isLayoutContainer(c, byName)) continue;
    for (const ch of c.children ?? []) {
      if (byName.has(ch) && !parentOf.has(ch)) parentOf.set(ch, c);
    }
  }
  return { byId, byName, parentOf, partsOf };
}

export function breadcrumbOf(component: Component, hierarchy: Hierarchy): Component[] {
  const chain: Component[] = [component];
  const seen = new Set([component.name]);
  let cur = hierarchy.parentOf.get(component.name);
  while (cur && !seen.has(cur.name)) {
    chain.unshift(cur);
    seen.add(cur.name);
    cur = hierarchy.parentOf.get(cur.name);
  }
  return chain;
}

export function descendantsOf(root: Component, hierarchy: Hierarchy): Component[] {
  const out: Component[] = [];
  const seen = new Set([root.name]);
  const walk = (c: Component) => {
    for (const name of c.children ?? []) {
      if (seen.has(name)) continue;
      seen.add(name);
      const child = hierarchy.byName.get(name);
      if (child) {
        out.push(child);
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

export function isLayoutComponent(component: Component, hierarchy: Hierarchy): boolean {
  return isLayoutContainer(component, hierarchy.byName) || hierarchy.parentOf.has(component.name);
}

function modelPropName(component: Component): string | undefined {
  if (!component.model) return undefined;
  const mod = component.model.module.toLowerCase();
  const st = component.model.state.toLowerCase();
  const exact = component.props.find((p) => p.name.toLowerCase() === mod || p.name.toLowerCase() === st);
  if (exact) return exact.name;
  const modelStory = component.stories.find((s) => s.kind === "model");
  if (modelStory) {
    const key = Object.keys(modelStory.args).find((k) => component.props.some((p) => p.name === k && p.kind === "object"));
    if (key) return key;
  }
  return component.props.find((p) => p.kind === "object")?.name;
}

export function buildStageArgs(
  target: Component,
  story: Story | undefined,
  simState: unknown,
  edits: Record<string, Arg> = {},
): Record<string, unknown> {
  const modelStory = target.stories.find((s) => s.kind === "model");
  const mProp = modelPropName(target);
  const fallbackModel = mProp ? modelStory?.args[mProp] : undefined;
  const base: Record<string, unknown> = {
    ...(modelStory?.args ?? {}),
    ...(story?.args ?? {}),
  };
  if (mProp && simState !== undefined) base[mProp] = simState;
  else if (mProp && base[mProp] === undefined && fallbackModel !== undefined) base[mProp] = fallbackModel;
  return { ...base, ...edits };
}

export function usePreviewHost(): PreviewInfo {
  const [info, setInfo] = useState<PreviewInfo>(() => cachedPreview() ?? { url: null, mode: "none" });
  useEffect(() => {
    let active = true;
    fetchPreview().then(
      (res) => { if (active) setInfo(res); },
      () => { if (active) setInfo({ url: null, mode: "none" }); },
    );
    return () => { active = false; };
  }, []);
  return info;
}

export function useModelSim(moduleName: string | undefined, active = true) {
  const [result, setResult] = useState<{ module: string; sim: SimResult; stepCount: number } | undefined>();
  const [busyState, setBusyState] = useState<{ module: string; token: object } | undefined>();
  const reqRef = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    const req = ++reqRef.current;
    busyRef.current = false;
    let cancelled = false;
    if (!moduleName || !active) return () => { cancelled = true; };
    postSim({ module: moduleName }).then(
      (sim) => { if (!cancelled && reqRef.current === req) setResult({ module: moduleName, sim, stepCount: 0 }); },
      (err: unknown) => {
        if (!cancelled && reqRef.current === req) {
          setResult({ module: moduleName, sim: { available: false, module: moduleName, error: err instanceof Error ? err.message : undefined }, stepCount: 0 });
        }
      },
    );
    return () => { cancelled = true; };
  }, [moduleName, active]);

  const current = moduleName && active && result?.module === moduleName ? result : undefined;
  const sim = current?.sim;
  const stepCount = current?.stepCount ?? 0;
  const loading = Boolean(moduleName && active && !current);
  const busy = Boolean(moduleName && active && busyState?.module === moduleName);

  const runSimRequest = async (body: { module: string; state?: unknown; event?: unknown; by?: unknown }, nextSteps: number) => {
    const req = ++reqRef.current;
    const token = {};
    busyRef.current = true;
    setBusyState({ module: body.module, token });
    try {
      const next = await postSim(body);
      if (reqRef.current === req) setResult({ module: body.module, sim: next, stepCount: nextSteps });
    } catch (err: unknown) {
      toast(err instanceof Error ? err.message : "Simulation request failed");
    } finally {
      if (reqRef.current === req) busyRef.current = false;
      setBusyState((cur) => (cur?.token === token ? undefined : cur));
    }
  };

  const step = async (event: unknown, by?: unknown) => {
    if (!moduleName || !active || !sim?.available || busyRef.current) return;
    await runSimRequest({ module: moduleName, state: sim.state, event, by }, stepCount + 1);
  };

  const reset = async () => {
    if (!moduleName || !active) return;
    await runSimRequest({ module: moduleName }, 0);
  };

  return { sim, loading, busy, stepCount, step, reset };
}

export function dispatchPreviewAction(
  prop: string,
  actionArgs: unknown[],
  sim: SimResult | undefined,
  step: (event: unknown, by?: unknown) => Promise<void>,
  busy = false,
): string {
  const summary = `${prop}(${actionArgs.map((a) => JSON.stringify(a)).join(", ")})`;
  if (busy || !sim?.available || !sim.enabledEvents?.length) return summary;
  const match = /^on([A-Z]\w*)$/.exec(prop);
  if (!match) return summary;
  const base = match[1][0].toLowerCase() + match[1].slice(1);
  const candidates = typeof actionArgs[0] === "boolean"
    ? [actionArgs[0] ? `go${match[1]}` : `goOff${match[1].replace(/^On/i, "")}`, base]
    : [base];
  const ev = sim.enabledEvents.find((e) => e.allowed && candidates.includes(e.name));
  if (ev) void step(ev.sampleEvent, ev.sender);
  return summary;
}
