import type { Snapshot } from "../project.ts";

const NON_REACT_APP_COMMAND = /^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:cargo|uv|python3?|forge|anchor|swift|gradle|\.\/gradlew)\b/i;

export function projectText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function projectIdText(value: string): string {
  const text = projectText(value);
  const plain = text.startsWith("{") && text.endsWith("}") ? text.slice(1, -1) : text;
  return /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(plain) ? plain.toLowerCase() : plain;
}
const missingComponentsProjects = new Set<string>();

/** Display a package.json script with `pnpm ` and a full configured `studio.dev` command as-is. */
export function formatAppCommand(script: string): string {
  const trimmed = projectText(script);
  if (!trimmed) return "";
  return /[\s=/]/.test(trimmed) ? trimmed : `pnpm ${trimmed}`;
}

/** Whether Studio should request `/api/components` for `snap` (false for non-React repos or projects known to lack a catalog). */
export function shouldFetchComponents(snap: Snapshot): boolean {
  const projectId = projectIdText(snap.project.id);
  if (Object.values(snap.graphs).some((graph) => graph.components.length > 0)) {
    missingComponentsProjects.delete(projectId);
    return true;
  }
  if (missingComponentsProjects.has(projectId)) return false;
  const script = snap.app.script === undefined ? undefined : projectText(snap.app.script);
  if (script && NON_REACT_APP_COMMAND.test(script)) return false;
  return true;
}

/** Remember that `projectId` returned 404 for `/api/components` so later refreshes do not re-poll it. */
export function markComponentsUnavailable(projectId: string): void {
  const plain = projectIdText(projectId);
  if (plain) missingComponentsProjects.add(plain);
}
