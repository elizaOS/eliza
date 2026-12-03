// spec/client.md, "An edit the user makes is checked against what they see, numbered and queued"
import { memo, useMemo, useState } from "react";
import { view } from "../../../gen/client.ts";
import { type Op, type Todo, opAllowed } from "../../../gen/todo.ts";
import { cn, focusRing } from "../lib/cn.ts";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Checkbox.tsx";
import { Input } from "./Input.tsx";
import type { TodoListProps } from "./TodoList.tsx";

export type TodoRowProps = TodoListProps & { todo: Todo; isPending?: boolean };

/**
 * One to-do: tick it, rename it in place by its title, or remove it. Faint while the server has not answered an edit of it.
 * @model spec/client.md
 */
export const TodoRow = memo(function TodoRow({
  client,
  todos: providedTodos,
  isPending,
  todo: { id, title, done },
  onEdit,
}: TodoRowProps) {
  /** The title being typed, while renaming. */
  const [draft, setDraft] = useState<string>();
  const todos = useMemo(() => providedTodos ?? view(client), [providedTodos, client]);
  const pending = isPending ?? client.pending.some((p) => p.op.id === id);
  const renamed = draft?.trim() ?? "";
  const stop = () => setDraft(undefined);
  const tick: Op = { tag: "SetDone", id, done: !done };
  const rename: Op = { tag: "Rename", id, title: renamed };
  const remove: Op = { tag: "Remove", id };
  const canTick = opAllowed(todos, tick);
  const canRenameCurrent = opAllowed(todos, { tag: "Rename", id, title });
  const canRemove = opAllowed(todos, remove);
  return (
    <li className={cn("flex items-center gap-2 border-b py-2", pending && "opacity-50")}>
      <Checkbox checked={done} disabled={!canTick} aria-label={`Mark ${title} ${done ? "not done" : "done"}`} onCheckedChange={() => onEdit(tick)} />
      {draft === undefined ? (
        <button type="button" disabled={!canRenameCurrent} aria-label={`Rename ${title}`} onClick={() => setDraft(title)} className={cn(focusRing, "flex-1 rounded-sm text-left", done && "text-muted-foreground line-through")}>
          {title}
        </button>
      ) : (
        <form
          className="flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (renamed !== title && opAllowed(todos, rename)) onEdit(rename);
            stop();
          }}
        >
          <Input autoFocus value={draft} onFocus={(event) => event.target.select()} aria-label={`New title of ${title}`} onChange={(event) => setDraft(event.target.value)} onBlur={stop} onKeyDown={(event) => event.key === "Escape" && stop()} />
        </form>
      )}
      <Button variant="ghost" aria-label={`Remove ${title}`} disabled={!canRemove} onClick={() => onEdit(remove)}>
        ×
      </Button>
    </li>
  );
});
