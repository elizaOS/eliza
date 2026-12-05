// Non-component helpers, hooks, and the component catalog ManagedRuntime split out of Components.tsx for React Fast Refresh.
import { useEffect, useRef, useState } from "react";
import { ManagedRuntime } from "effect";
import { machine } from "../../gen/components.effect.vibe";
import type { SimResult } from "../graph.ts";
import type { Component, ComponentIndex, Story } from "../../../stories/emit.ts";
import { cachedPreview, fetchPreview, postSim, type PreviewHostInfo } from "./studio.ts";

export type Arg = string | number | boolean;
export type PreviewInfo = PreviewHostInfo;
export interface Hierarchy {
  byId: Map<string, Component>;
  byName: Map<string, Component>;
  parentOf: Map<string, Component>;
  partsOf: Map<string, Component[]>;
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
  const cataloguedChildren = (component.children ?? []).filter((ch) => byName.has(ch));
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

export function useModelSim(moduleName: string | undefined) {
  const [result, setResult] = useState<{ module: string; sim: SimResult } | undefined>();
  const [busyState, setBusyState] = useState<{ module: string; token: object } | undefined>();
  const reqRef = useRef(0);
  const busyRef = useRef(false);

  useEffect(() => {
    const req = ++reqRef.current;
    busyRef.current = false;
    let cancelled = false;
    if (!moduleName) return () => { cancelled = true; };
    postSim({ module: moduleName }).then(
      (sim) => { if (!cancelled && reqRef.current === req) setResult({ module: moduleName, sim }); },
      () => { if (!cancelled && reqRef.current === req) setResult({ module: moduleName, sim: { available: false, module: moduleName } }); },
    );
    return () => { cancelled = true; };
  }, [moduleName]);

  const sim = moduleName && result?.module === moduleName ? result.sim : undefined;
  const busy = Boolean(moduleName && busyState?.module === moduleName);

  const runSimRequest = async (body: { module: string; state?: unknown; event?: unknown; by?: unknown }) => {
    const req = ++reqRef.current;
    const token = {};
    busyRef.current = true;
    setBusyState({ module: body.module, token });
    try {
      const next = await postSim(body);
      if (reqRef.current === req) setResult({ module: body.module, sim: next });
    } finally {
      if (reqRef.current === req) busyRef.current = false;
      setBusyState((cur) => (cur?.token === token ? undefined : cur));
    }
  };

  const step = async (event: unknown, by?: unknown) => {
    if (!moduleName || !sim?.available || busyRef.current) return;
    await runSimRequest({ module: moduleName, state: sim.state, event, by });
  };

  const reset = async () => {
    if (!moduleName) return;
    await runSimRequest({ module: moduleName });
  };

  return { sim, busy, step, reset };
}

export function dispatchPreviewAction(
  prop: string,
  actionArgs: unknown[],
  sim: SimResult | undefined,
  step: (event: unknown, by?: unknown) => Promise<void>,
  busy = false,
): string {
  const summary = `${prop}(${actionArgs.map((a) => JSON.stringify(a)).join(", ")})`;
  if (!busy && prop === "onOnline" && typeof actionArgs[0] === "boolean" && sim?.available) {
    const targetName = actionArgs[0] ? "goOnline" : "goOffline";
    const ev = sim.enabledEvents?.find((e) => e.name === targetName && e.allowed);
    if (ev) void step(ev.sampleEvent, ev.sender);
  }
  return summary;
}
