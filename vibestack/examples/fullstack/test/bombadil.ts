// spec/todo.md, "A new to-do needs a title and an id never used before; other edits need a live to-do"
import { always } from "@antithesishq/bombadil";
import { extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const blankTitleRefused = extract(({ document }) => {
  const root = document.getElementById("root");
  if (!root || root.childElementCount === 0) return true;
  const title = document.querySelector<HTMLInputElement>('input[aria-label="New to-do"]');
  const add = document.querySelector<HTMLButtonElement>('button[aria-label="Add"]');
  if (!title || !add) return false;
  return title.value.trim() !== "" || add.disabled;
});

export const blankTitleCannotBeAdded = always(() => blankTitleRefused.current);
