// spec/console/index.md, "Story: See each saved change reach my running agent"
import { Layer, ManagedRuntime } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { StrictMode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ready } from "../gen/console.react.ts";
import { consoleLayer, received } from "./agent.vibe";
import { Console } from "./Console.tsx";
import "./main.css";

const root = createRoot(document.getElementById("root")!);
const runtimeOf = (layer: typeof consoleLayer) => ManagedRuntime.make(Layer.provide(layer, KeyValueStore.layerStorage(() => localStorage)));
type ConsoleRuntime = ReturnType<typeof runtimeOf>;

let latest = runtimeOf(consoleLayer);
let showing: ConsoleRuntime | undefined;
let receive = received;

async function show(runtime: ConsoleRuntime) {
  await ready(runtime);
  if (runtime !== latest) return runtime.dispose();
  // eslint-disable-next-line @eslint-react/dom-no-flush-sync -- the previous runtime is disposed only once no mounted component holds it
  flushSync(() => root.render(<StrictMode><Console runtime={runtime} /></StrictMode>));
  const previous = showing;
  showing = runtime;
  return previous?.dispose();
}

void show(latest);

import.meta.hot?.on("eliza:agent", (event: unknown) => void latest.runPromiseExit(receive(event)));
const synchronize = () => import.meta.hot?.send("eliza:console");
import.meta.hot?.on("vite:ws:connect", synchronize);
synchronize();

import.meta.hot?.accept("./agent.vibe", (saved) => {
  if (saved === undefined) return;
  if (!Layer.isLayer(saved.consoleLayer)) return import.meta.hot!.invalidate("agent.vibe no longer exports consoleLayer");
  receive = saved.received as typeof received;
  latest = runtimeOf(saved.consoleLayer as typeof consoleLayer);
  void show(latest);
});
