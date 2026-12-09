// spec/client.md, "An edit the user makes is checked against what they see, numbered and queued"
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { type Client, view } from "../../../gen/client.ts";
import { type Op, type Todo, opAllowed } from "../../../gen/todo.ts";
import { cn, focusRing } from "../lib/cn.ts";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Checkbox.tsx";
import { Input } from "./Input.tsx";

export interface TodoRowProps {
  client?: Client;
  todos?: Todo[];
  todo: Todo;
  isPending?: boolean;
  canTick?: boolean;
  canRename?: boolean;
  canRemove?: boolean;
  onEdit: (edit: Op) => void;
}

/**
 * One to-do: tick it, rename it in place by its title, or remove it. Faint while the server has not answered an edit of it.
 * @model spec/client.md
 */
export const TodoRow = memo(function TodoRow({
  client,
  todos: providedTodos,
  isPending,
  canTick: providedCanTick,
  canRename: providedCanRename,
  canRemove: providedCanRemove,
  todo: { id, title, done, deleted },
  onEdit,
}: TodoRowProps) {
  const [draft, setDraft] = useState<string>();
  const restoreFocus = useRef(false);
  const renameButtonRef = useCallback((node: HTMLButtonElement | null) => {
    if (node && restoreFocus.current) {
      restoreFocus.current = false;
      node.focus();
    }
  }, []);
  const todos = useMemo(
    () => (providedTodos ?? (client ? view(client) : undefined)),
    [providedTodos, client],
  );
  const pending = isPending ?? (client ? client.pending.some((p) => p.op.id === id) : false);
  const renamed = draft?.trim() ?? "";
  const stop = (refocus = false) => {
    if (refocus) restoreFocus.current = true;
    setDraft(undefined);
  };
  const tick: Op = { tag: "SetDone", id, done: !done };
  const rename: Op = { tag: "Rename", id, title: renamed };
  const remove: Op = { tag: "Remove", id };
  const canTick = providedCanTick ?? (todos ? opAllowed(todos, tick) : !deleted);
  const canRenameCurrent = providedCanRename ?? (todos ? opAllowed(todos, { tag: "Rename", id, title }) : !deleted && title !== "");
  const canRemove = providedCanRemove ?? (todos ? opAllowed(todos, remove) : !deleted);
  const commitRename = (refocus = false) => {
    const allowed = todos ? opAllowed(todos, rename) : !deleted && renamed !== "";
    if (renamed !== title && allowed) onEdit(rename);
    stop(refocus);
  };
  return (
    <li className={cn("flex items-center gap-2 border-b py-2", pending && "opacity-50")}>
      <Checkbox checked={done} disabled={!canTick} aria-label={`Mark ${title} ${done ? "not done" : "done"}`} onCheckedChange={() => onEdit(tick)} />
      {draft === undefined ? (
        <button ref={renameButtonRef} type="button" disabled={!canRenameCurrent} aria-label={`Rename ${title}`} onClick={() => setDraft(title)} className={cn(focusRing, "flex-1 rounded-sm text-left", done && "text-muted-foreground line-through")}>
          {title}
        </button>
      ) : (
        <form
          className="flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            commitRename(true);
          }}
        >
          <Input
            autoFocus
            value={draft}
            onFocus={(event) => event.target.select()}
            aria-label={`New title of ${title}`}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => commitRename(false)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                stop(true);
              }
            }}
          />
        </form>
      )}
      <Button variant="ghost" aria-label={`Remove ${title}`} disabled={!canRemove} onClick={() => onEdit(remove)}>
        ×
      </Button>
    </li>
  );
});
