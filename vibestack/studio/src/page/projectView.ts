import type { Snapshot } from "../project.ts";

const NON_REACT_APP_COMMAND = /^(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:cargo|uv|python3?|forge|anchor|swift|gradle|\.\/gradlew)\b/;
const missingComponentsProjects = new Set<string>();

/** Display a package.json script with `pnpm ` and a full configured `studio.dev` command as-is. */
export function formatAppCommand(script: string): string {
  const trimmed = script.trim();
  if (trimmed === "") return trimmed;
  return /[\s=/]/.test(trimmed) ? trimmed : `pnpm ${trimmed}`;
}

/** Whether Studio should request `/api/components` for `snap` (false for non-React repos or projects known to lack a catalog). */
export function shouldFetchComponents(snap: Snapshot): boolean {
  const projectId = snap.project.id;
  if (Object.values(snap.graphs).some((graph) => graph.components.length > 0)) {
    missingComponentsProjects.delete(projectId);
    return true;
  }
  if (missingComponentsProjects.has(projectId)) return false;
  const script = snap.app.script?.trim();
  if (script && NON_REACT_APP_COMMAND.test(script)) return false;
  return true;
}

/** Remember that `projectId` returned 404 for `/api/components` so later refreshes do not re-poll it. */
export function markComponentsUnavailable(projectId: string): void {
  missingComponentsProjects.add(projectId);
}
