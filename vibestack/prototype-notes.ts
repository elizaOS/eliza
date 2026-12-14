import fs from "node:fs";
import path from "node:path";

/** Where Studio keeps the notes a person leaves on a prototype, relative to the project root. */
export const PROTOTYPE_NOTES = "prototype/.notes.json";

/** The notes a person left in Studio and no one has applied yet: one line each, or why Studio could not read the file. Nothing when there is no file, or no prototype directory for one, or it holds no notes. */
export function pendingNotes(root: string): { readonly notes: readonly string[] } | { readonly unreadable: string } | undefined {
  const file = path.join(root, PROTOTYPE_NOTES);
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return { unreadable: `it cannot be read (${code ?? String(error)})` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { unreadable: "it is not a regular file" };
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { unreadable: `it cannot be read (${(error as NodeJS.ErrnoException).code ?? String(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { unreadable: "it is not valid JSON" };
  }
  const notes = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && (parsed as { v?: unknown }).v === 1 ? (parsed as { notes?: unknown }).notes : undefined;
  if (!Array.isArray(notes)) return { unreadable: "it does not hold v: 1 and a notes array" };
  if (notes.length === 0) return undefined;
  return {
    notes: notes.map((entry: unknown) => {
      const { file: on, note } = typeof entry === "object" && entry !== null ? entry as { file?: unknown; note?: unknown } : {};
      const said = typeof note === "string" ? note.replace(/\s+/g, " ").trim() : "";
      const label = typeof on === "string" ? on.replace(/\s+/g, " ").trim() : "";
      const points = Array.from(said);
      return `${label === "" ? "?" : label}: ${points.length > 80 ? `${points.slice(0, 79).join("")}…` : said}`;
    }),
  };
}

/** What an agent is told about notes still waiting in Studio, naming the file as `shown`, or nothing when none wait. */
export function notesLine(root: string, shown = PROTOTYPE_NOTES): string | undefined {
  const pending = pendingNotes(root);
  if (!pending) return undefined;
  if ("unreadable" in pending) return `Studio cannot read ${shown}: ${pending.unreadable}. Write it as {"v":1,"notes":[…]}, or remove it if it holds no notes still to apply.`;
  const waiting = pending.notes.length === 1 ? "1 note a person left in Studio waits" : `${pending.notes.length} notes a person left in Studio wait`;
  return `${waiting} in ${shown}: apply each to the prototype and the spec, then remove it from the file.`;
}

/** The notes line for the nearest directory at or above `cwd`, up to its repository's root, whose prototype/ holds notes. */
export function notesLineAbove(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const line = notesLine(dir, path.join(dir, PROTOTYPE_NOTES));
    if (line) return line;
    if (fs.existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir) return undefined;
  }
}
