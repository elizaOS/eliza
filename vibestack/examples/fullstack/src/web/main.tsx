// spec/client.md, "Story: Edit the list in the browser"; spec/client.md, "Story: Hear back from the server"
import { Effect, ManagedRuntime } from "effect";
import { StrictMode, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useMachine } from "../../gen/client.react.ts";
import { initial } from "../../gen/client.ts";
import type { Op } from "../../gen/todo.ts";
import { TodoPage } from "./components/TodoPage.tsx";
import "./index.css";
import { Tab, browser, newId } from "./sync.vibe";

interface HotState {
  root?: Root;
}

const name = crypto.getRandomValues(new Uint32Array(4)).join("-");
const runtime = ManagedRuntime.make(browser(location.origin, name));
const run = (use: (tab: Tab.Shape) => Effect.Effect<unknown, unknown>) => runtime.runFork(Effect.flatMap(Effect.service(Tab), use));
const listening = run((tab) => tab.listen());

function App() {
  const { state: client = initial, send } = useMachine(runtime);
  const onEdit = useCallback((op: Op) => { run((tab) => tab.edit(op)); }, []);
  const onOnline = useCallback((online: boolean) => {
    if (online) run((tab) => tab.goOnline());
    else send({ type: "goOffline" });
  }, [send]);
  return <TodoPage client={client} id={newId(name, client)} onEdit={onEdit} onOnline={onOnline} />;
}

const hotState = import.meta.hot?.data as HotState | undefined;
const root = hotState?.root ?? createRoot(document.getElementById("root")!);

root.render(<StrictMode><App /></StrictMode>);

if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose((data: HotState) => {
    data.root = root;
    listening.interruptUnsafe();
    void runtime.dispose();
  });
}
