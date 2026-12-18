import { findCodeBraceBlockEnd } from "../util.ts";
import { rustPaths } from "./rust-lex.ts";

// eslint-disable-next-line no-control-regex
export function rustEvidenceText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "");
}

export function rustEvidenceName(value: string): string {
  return rustEvidenceText(value).trim();
}

const matchesGenerated = (crate: string, generated?: string) => {
  const plain = rustEvidenceName(crate);
  const plainGenerated = generated === undefined ? undefined : rustEvidenceName(generated);
  return plain === "gen" || plain === plainGenerated || plain.endsWith("_gen");
};

export function rustOracleIssues(code: readonly string[], generated?: string): string[] {
  const source = rustEvidenceText(code.join("\n"));
  const issues = new Set<string>();
  function check(rawParts: string[], line: number) {
    const parts = rawParts.map((part) => rustEvidenceName(part));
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
  const plainIgnored = new Set([...ignored].map((entry) => rustEvidenceName(entry)));
  const model = new Set<string>();
  const shell = new Set([...[...appCrates].map((entry) => rustEvidenceName(entry)), "crate", "super"]);
  for (const item of rustPaths(rustEvidenceText(code.join("\n")), false)) {
    const crate = rustEvidenceName(item.path[0]!);
    const name = rustEvidenceName(item.name);
    if (matchesGenerated(crate, generated)) model.add(name);
    else if (shell.has(crate) || !plainIgnored.has(crate)) shell.add(name);
  }
  const helpers = new Map<string, [number, number]>();
  for (let i = 0; i < code.length; i++) {
    const name = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/.exec(rustEvidenceText(code[i]!))?.[1];
    if (name) helpers.set(rustEvidenceName(name), [i + 1, findCodeBraceBlockEnd(code, i, ".rs")]);
  }
  return (start, end) => {
    let usesGen = false;
    const seen = new Set<string>();
    const ranges: [number, number][] = [[start, end]];
    for (const [from, to] of ranges) {
      const scope = inlineModules.find((m) => from >= m.body && from <= m.end);
      const text = rustEvidenceText(code.slice(from - 1, to).join("\n")).replace(/\buse\s+[^;]+;/g, "");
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
        if (outside && shell.has("*") && !plainIgnored.has(id) && (ref[0] !== id || /^[a-z_]/.test(id))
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
