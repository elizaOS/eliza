// The studio's page: 48px top pipeline bar, 224px left rail, active lens canvas (Stories, States, Layout, Split),
// on-demand Activity Drawer, and ⌘K Command Palette. README, "Studio".
import { Component, Suspense, lazy, useEffect, useState, type ReactNode } from "react";
import { Alert, Button, EmptyState, Skeleton, Spinner, cn } from "@repo/ui";
import {
  S, can, connect, current, dirtySpecs, doneEditing, focusLater, focusRow, graphOf, setCmdOpen,
  setDrawer, toggleProtoMode, toggleRail, undo, useStudio, useStudioSelector,
} from "./studio.ts";
import { TopBar } from "./TopBar.tsx";
import { Rail } from "./Rail.tsx";
import { Spec } from "./Spec.tsx";
const Components = lazy(() => import("./Components.tsx").then((m) => ({ default: m.Components })));
const StateGraph = lazy(() => import("./StateGraph.tsx").then((m) => ({ default: m.StateGraph })));
const SplitView = lazy(() => import("./SplitView.tsx").then((m) => ({ default: m.SplitView })));
const Prototypes = lazy(() => import("./Prototypes.tsx").then((m) => ({ default: m.Prototypes })));
const BuildOverlays = lazy(() => import("./Build.tsx").then((m) => ({ default: m.BuildOverlays })));

class ChunkErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="mx-auto flex w-full max-w-160 flex-col gap-3 p-6">
        <Alert variant="destructive">Could not load this view. Studio may be offline or rebuilt — your unsaved edits are preserved.</Alert>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>Retry</Button>
          <Button variant="outline" size="sm" onClick={() => location.reload()}>Reload page</Button>
        </div>
      </div>
    );
  }
}

const ViewFallback = () => (
  <div className="mx-auto flex w-full max-w-220 flex-col gap-4 px-8 pt-6">
    <Skeleton className="h-8 w-1/2" />
    <Skeleton className="h-48" />
  </div>
);

function ToastBar() {
  const activeToast = useStudioSelector(() => S.toast);
  return (
    <div role="status" aria-live="polite"
      className={cn("fixed bottom-6 left-1/2 z-40 flex max-w-[80vw] -translate-x-1/2 items-center gap-3 rounded-lg bg-foreground px-3.5 py-2 text-background transition-all duration-base",
        activeToast ? "opacity-100" : "pointer-events-none translate-y-5 opacity-0")}>
      <span>{activeToast?.text}</span>
      {activeToast?.action && <button type="button" className="font-semibold underline" onClick={() => { activeToast.action!.run(); }}>{activeToast.action.label}</button>}
    </div>
  );
}

export function App() {
  useStudio();
  const [publishing, setPublishing] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const openPublish = () => { if (!S.publishing && can({ type: "publish", changes: 0 })) setPublishing(true); };
  const hasOverlay = S.drawer || S.cmdOpen || publishing || discarding || S.reviewOpen || S.overwrite.length > 0;

  useEffect(() => {
    const disconnect = connect();
    const keys = (e: KeyboardEvent) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); openPublish(); }
      else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setCmdOpen(!S.cmdOpen); }
      else if ((e.metaKey || e.ctrlKey) && e.key === "\\") { e.preventDefault(); toggleRail(); }
      else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !typing && S.history.length) { e.preventDefault(); undo(); }
      else if (!e.metaKey && !e.ctrlKey && !e.altKey && !typing && S.view === "prototypes" && e.key.toLowerCase() === "c" && !document.querySelector("[role=dialog]")) { e.preventDefault(); toggleProtoMode(); }
      else if (e.key === "Escape" && !document.querySelector("[role=dialog]")) {
        if (typing && S.editing.size) {
          const id = document.activeElement?.closest<HTMLElement>("[data-uid]")?.dataset.uid;
          if (id && S.editing.has(id)) { doneEditing(id); focusRow(id); }
        } else if (S.drawer) {
          setDrawer(false);
        }
      }
    };
    // spec/index.md, "Edits stay in the page until they are published or discarded"
    const leaving = (e: BeforeUnloadEvent) => { if (dirtySpecs().length) e.preventDefault(); };
    document.addEventListener("keydown", keys);
    window.addEventListener("beforeunload", leaving);
    return () => { disconnect(); document.removeEventListener("keydown", keys); window.removeEventListener("beforeunload", leaving); };
  }, []);

  const spec = current();
  const graph = spec ? graphOf(spec.file) : undefined;
  return (
    <>
      <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground max-sm:h-auto max-sm:min-h-screen">
        <TopBar onPublish={openPublish} onDiscard={() => setDiscarding(true)} />
        <div className="flex min-h-0 flex-1 overflow-hidden max-sm:flex-col">
          {!S.railCollapsed && <Rail />}
          <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
            {(S.offline || S.snap?.problem) && (
              <div className="flex flex-none flex-col gap-2 px-6 pt-4">
                {S.offline && <Alert variant="warn">Disconnected</Alert>}
                {S.snap?.problem && <Alert variant="destructive" className="whitespace-pre-wrap">{S.snap.problem}</Alert>}
              </div>
            )}
            {S.view === "prototypes" ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ChunkErrorBoundary key={S.view}>
                  <Suspense fallback={<ViewFallback />}><Prototypes /></Suspense>
                </ChunkErrorBoundary>
              </div>
            ) : !S.snap ? (
              <div className="mx-auto flex w-full max-w-220 flex-col gap-4 px-8 pt-6"><Skeleton className="h-8 w-1/2" /><Skeleton className="h-24" /><Skeleton className="h-24" /></div>
            ) : S.view === "components" && S.components ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ChunkErrorBoundary key={S.view}>
                  <Suspense fallback={<ViewFallback />}><Components index={S.components} /></Suspense>
                </ChunkErrorBoundary>
              </div>
            ) : S.view === "split" && S.components ? (
              <ChunkErrorBoundary key={S.view}>
                <Suspense fallback={<ViewFallback />}><SplitView spec={spec} graph={graph} index={S.components} /></Suspense>
              </ChunkErrorBoundary>
            ) : S.view === "states" && spec ? (
              <ChunkErrorBoundary key={S.view}>
                <Suspense fallback={<ViewFallback />}><StateGraph spec={spec} graph={graph} /></Suspense>
              </ChunkErrorBoundary>
            ) : spec ? (
              <Spec spec={spec} />
            ) : !S.snap.problem ? (
              <div className="flex flex-1 items-center justify-center p-8">
                <EmptyState title="No specs yet"><Button variant="outline" onClick={() => focusLater("[data-newspec]")}>New spec</Button></EmptyState>
              </div>
            ) : null}
          </main>
        </div>
      </div>
      {hasOverlay && (
        <ChunkErrorBoundary key={`${S.drawer}:${S.cmdOpen}:${publishing}:${discarding}:${S.reviewOpen}:${S.overwrite.length}`}>
          <Suspense fallback={<div role="status" aria-label="Loading overlay" className="fixed inset-0 z-40 flex items-center justify-center bg-background/20"><Spinner label="Loading" /></div>}>
            <BuildOverlays publishing={publishing} setPublishing={setPublishing} discarding={discarding} setDiscarding={setDiscarding} />
          </Suspense>
        </ChunkErrorBoundary>
      )}
      <ToastBar />
    </>
  );
}
