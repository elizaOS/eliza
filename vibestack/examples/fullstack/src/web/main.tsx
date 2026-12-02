// spec/client.md, "Story: Edit the list in the browser"; spec/client.md, "Story: Hear back from the server"
import { Effect, ManagedRuntime } from "effect";
import { StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useMachine } from "../../gen/client.react.ts";
import { initial } from "../../gen/client.ts";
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
  return <TodoPage client={client} id={newId(name, client)} onEdit={(op) => run((tab) => tab.edit(op))} onOnline={(online) => (online ? run((tab) => tab.goOnline()) : send({ type: "goOffline" }))} />;
}

const hot = import.meta.hot;
const hotState = hot?.data as HotState | undefined;
const root = hotState?.root ?? createRoot(document.getElementById("root")!);

root.render(<StrictMode><App /></StrictMode>);

if (hot) {
  hot.dispose((data: HotState) => {
    data.root = root;
    listening.interruptUnsafe();
    void runtime.dispose();
  });
}
