import { findCodeBraceBlockEnd } from "../util.ts";
import { rustPaths } from "./rust-lex.ts";

const matchesGenerated = (crate: string, generated?: string) =>
  crate === "gen" || crate === generated || crate.endsWith("_gen");

export function rustOracleIssues(code: readonly string[], generated?: string): string[] {
  const source = code.join("\n");
  const issues = new Set<string>();
  function check(parts: string[], line: number) {
    const [crate, mod] = parts;
    if (!crate || !matchesGenerated(crate, generated)) return;
    if (mod === "_conformance" || mod?.endsWith("_conformance") || mod === "_emulate") return;
    const executable = mod?.endsWith("_machine") && (parts[2] === "Machine" || parts[2] === "AsyncMachine");
    if (!executable && parts.length >= 3 && /^[A-Z]/.test(parts.at(-1)!)) return;
    issues.add(line + ": imports oracle from " + parts.join("::"));
  }
  for (const item of rustPaths(source, true)) check(item.path, item.line);
  return [...issues];
}

export function rustTestReach(
  code: readonly string[],
  generated: string | undefined,
  appCrates: ReadonlySet<string>,
  ignored: ReadonlySet<string>,
  inlineModules: readonly { body: number; end: number }[],
): (start: number, end: number) => boolean {
  const model = new Set<string>();
  const shell = new Set([...appCrates, "crate", "super"]);
  for (const item of rustPaths(code.join("\n"), false)) {
    const crate = item.path[0]!;
    if (matchesGenerated(crate, generated)) model.add(item.name);
    else if (shell.has(crate) || !ignored.has(crate)) shell.add(item.name);
  }
  const helpers = new Map<string, [number, number]>();
  for (let i = 0; i < code.length; i++) {
    const name = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/.exec(code[i]!)?.[1];
    if (name) helpers.set(name, [i + 1, findCodeBraceBlockEnd(code, i, ".rs")]);
  }
  return (start, end) => {
    let usesGen = false;
    const seen = new Set<string>();
    const ranges: [number, number][] = [[start, end]];
    for (const [from, to] of ranges) {
      const scope = inlineModules.find((m) => from >= m.body && from <= m.end);
      const text = code.slice(from - 1, to).join("\n").replace(/\buse\s+[^;]+;/g, "");
      const body = text.slice(text.indexOf("{") + 1).replace(/\br#(?=[A-Za-z_])/g, "");
      for (const ref of body.matchAll(/(?<![.\w])([A-Za-z_]\w*)(?:\s*::\s*[A-Za-z_]\w*)*/g)) {
        const id = ref[1]!;
        if (model.has(id) || matchesGenerated(id, generated)) {
          usesGen = true;
          continue;
        }
        if (shell.has(id)) return false;
        const helper = helpers.get(id);
        const outside = !helper || (scope && (helper[0] < scope.body || helper[0] > scope.end));
        if (outside && shell.has("*") && !ignored.has(id) && (ref[0] !== id || /^[a-z_]/.test(id))
          && /^\s*\(/.test(body.slice(ref.index + ref[0].length))) return false;
        if (helper && !seen.has(id)) {
          seen.add(id);
          ranges.push(helper);
        }
      }
    }
    return usesGen;
  };
}
