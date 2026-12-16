// spec/console/index.md, "Story: See each saved change reach my running agent"
import { Alert, Button, EmptyState, Input, cn } from "@repo/ui";
import type { ManagedRuntime } from "effect";
import { useState } from "react";
import type { AgentLink, DevReport } from "../gen/console.ts";
import type { Machine } from "../gen/console.effect.vibe";
import { useMachine } from "../gen/console.react.ts";

export interface ConsoleProps {
  runtime: ManagedRuntime.ManagedRuntime<Machine, unknown>;
}

const linkTone: Record<AgentLink["tag"], string> = {
  Connecting: "bg-muted-foreground",
  Serving: "bg-ok",
  Restarting: "bg-warn",
  Down: "bg-destructive",
};

function reportTone(report: DevReport): string {
  switch (report.tag) {
    case "SwapDone": return report.outcome.tag === "Swapped" ? "bg-ok" : "bg-warn";
    case "NotLoaded": return "bg-destructive";
    case "AgentExited": return "bg-destructive";
    case "AgentRestarting": return "bg-warn";
    case "AgentUp": return "bg-info";
    default: {
      const unhandled: never = report;
      return unhandled;
    }
  }
}

function reportName(report: DevReport): string {
  switch (report.tag) {
    case "SwapDone": return report.name;
    case "NotLoaded": return report.name;
    case "AgentUp": return `epoch ${report.epoch}`;
    case "AgentRestarting": return report.cause;
    case "AgentExited": return `exit ${report.code}`;
    default: {
      const unhandled: never = report;
      return unhandled;
    }
  }
}

function reportDetail(report: DevReport): string {
  switch (report.tag) {
    case "SwapDone": return report.outcome.tag === "Swapped" ? `generation ${report.outcome.generation} · ${report.ms} ms` : report.outcome.tag === "Restored" ? report.outcome.cause : report.outcome.tag;
    case "NotLoaded": return report.cause;
    case "AgentUp": return report.plugins.join(", ");
    case "AgentRestarting": return "";
    case "AgentExited": return "";
    default: {
      const unhandled: never = report;
      return unhandled;
    }
  }
}

export function reportMatchesFilter(name: string, filter: string): boolean {
  return name.toLowerCase().includes(filter.trim().toLowerCase());
}

/** @model spec/console/index.md */
export function Console({ runtime }: ConsoleProps) {
  const { state, cause, can, send } = useMachine(runtime);
  const [filter, setFilter] = useState("");
  if (cause) return <Alert variant="destructive" className="m-6">Cannot read the console</Alert>;
  if (!state) return null;
  const { link, log, focus } = state;
  const shown = log.map((report, index) => ({ report, key: log.length - index }))
    .filter(({ report }) => reportMatchesFilter(reportName(report), filter) && (focus === "" || !("name" in report) || report.name === focus));
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <header className="flex items-center gap-3">
        <span role="img" aria-label={link.tag} className={cn("size-3 rounded-full", linkTone[link.tag])} />
        <h1 className="text-lg font-semibold">{link.tag === "Serving" ? `Epoch ${link.epoch}` : link.tag}</h1>
        {link.tag === "Serving" && <span className="font-mono text-sm text-muted-foreground">{link.instance.slice(0, 8)}</span>}
      </header>
      {link.tag === "Serving" && (
        <nav aria-label="Plugins" className="flex flex-wrap gap-2"
          data-story='spec/console/index.md, "Story: See each saved change reach my running agent"' data-quint="servedPlugins">
          {link.plugins.map((name) => (
            <Button key={name} size="sm" aria-pressed={focus === name} variant={focus === name ? "primary" : "outline"}
              data-story='spec/console/index.md, "Story: See each saved change reach my running agent"' data-quint="focusOn"
              disabled={!can({ type: "focusOn", name })} onClick={() => void send({ type: "focusOn", name })}>{name}</Button>
          ))}
        </nav>
      )}
      <Input aria-label="Filter" value={filter} onChange={(event) => setFilter(event.target.value)} />
      {shown.length === 0 ? <EmptyState title="No changes yet" /> : (
        <ol aria-label="Changes" className="flex flex-col gap-2"
          data-story='spec/console/index.md, "Story: See each saved change reach my running agent"' data-quint="logged">
          {shown.map(({ report, key }) => (
            <li key={key} className="flex items-center gap-3 rounded-md border border-border bg-card p-3">
              <span role="img" aria-label={report.tag} className={cn("size-2 rounded-full", reportTone(report))} />
              <span className="font-mono text-sm">{reportName(report)}</span>
              <span className="text-sm text-muted-foreground">{reportDetail(report)}</span>
            </li>
          ))}
        </ol>
      )}
    </main>
  );
}
