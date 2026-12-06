// spec/client.md, "Story: Edit the list in the browser"; spec/client.md, "Story: Hear back from the server"
import { Effect, ManagedRuntime } from "effect";
import { Component, type ReactNode, StrictMode, useCallback } from "react";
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

class ErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (this.state.failed) {
      return (
        <main role="alert" className="mx-auto max-w-lg px-4 py-8 text-destructive">
          Something went wrong rendering the to-do list. Reload the page to try again.
        </main>
      );
    }
    return this.props.children;
  }
}

const name = crypto.getRandomValues(new Uint32Array(4)).join("-");
const runtime = ManagedRuntime.make(browser(location.origin, name));
const run = (use: (tab: Tab.Shape) => Effect.Effect<unknown, unknown>) => runtime.runFork(Effect.flatMap(Effect.service(Tab), use));
const listening = run((tab) => tab.listen());

function App() {
  const { state: client = initial, cause, send } = useMachine(runtime);
  const onEdit = useCallback((op: Op) => { run((tab) => tab.enqueue(op)); }, []);
  const onOnline = useCallback((online: boolean) => {
    if (online) run((tab) => tab.goOnline());
    else send({ type: "goOffline" });
  }, [send]);
  return (
    <>
      {cause !== undefined && (
        <div role="alert" className="mx-auto max-w-lg px-4 pt-4 text-sm font-medium text-destructive">
          Sync stopped unexpectedly. Reload the page to reconnect.
        </div>
      )}
      <TodoPage client={client} id={newId(name, client)} onEdit={onEdit} onOnline={onOnline} />
    </>
  );
}

const hotState = import.meta.hot?.data as HotState | undefined;
const root = hotState?.root ?? createRoot(document.getElementById("root")!);

root.render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose((data: HotState) => {
    data.root = root;
    listening.interruptUnsafe();
    void runtime.dispose();
  });
}
