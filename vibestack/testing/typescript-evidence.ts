import type { tokenize } from "../util.ts";

export const SUBDIR_VITEST_CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.cts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
];

export const VITEST_CONFIG_NAMES = [
  ...SUBDIR_VITEST_CONFIG_NAMES,
  "vitest.workspace.ts",
  "vitest.workspace.js",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.cjs",
  "vite.config.mjs",
];

// Text is the source normaliser plus trim: one shared implementation,
// so the two can never drift apart.
export function typescriptEvidenceText(value: string): string {
  return typescriptEvidenceSource(value).trim();
}

// eslint-disable-next-line no-control-regex
export function typescriptEvidenceSource(value: string): string {
  // NFKC folds fullwidth/mathematical letters and combining marks strip,
  // so an identifier disguised either way still reads as the word it is;
  // tab/newline/CR in token text are preserved.
  return value.normalize("NFKC")
    .replace(/[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/gu, "")
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

export function typescriptEvidenceTokens<T extends { text: string }>(tokens: readonly T[]): T[] {
  return tokens.map((token) => ({ ...token, text: typescriptEvidenceSource(token.text) }))
}

type Tokens = NonNullable<ReturnType<typeof tokenize>>;

export function scriptTests(rawTokens: Tokens) {
  const tokens = typescriptEvidenceTokens(rawTokens) as Tokens;
  const word = (i: number) => /^[A-Za-z_$][\w$]*$/.test(tokens[i]?.text ?? "");
  const closing = new Int32Array(tokens.length).fill(-1);
  const openAt: number[] = [];
  const mentions = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    while (openAt.length && tokens[openAt.at(-1)!].depth >= tokens[i].depth) closing[openAt.pop()!] = i;
    openAt.push(i);
    if (word(i)) mentions.set(tokens[i].text, (mentions.get(tokens[i].text) ?? 0) + 1);
  }
  const close = (i: number) => closing[i];
  const starts = tokens.flatMap((t, i) => t.depth === 0 && (i === 0 || (t.fresh || tokens[i - 1].text === ";") && word(i) && !/[=,.:?+\-*/%&|^<>!~]$/.test(tokens[i - 1].text)) ? [i] : []);
  const statements = starts.map((from, n) => ({ from, to: (starts[n + 1] ?? tokens.length) - 1 }));
  const runners = new Set(["it", "test"]);
  const suites = new Set(["describe", "suite", "layer"]);
  const runnerNamespaces = new Set<string>();
  const layers = new Set(["layer"]);
  for (const { from: i, to } of statements) {
    if (tokens[i].text !== "import" || tokens[i + 1]?.text === "type") continue;
    let fromAt = i + 1;
    while (fromAt < to && (tokens[fromAt].depth !== 0 || tokens[fromAt].text !== "from")) fromAt++;
    if (fromAt >= to || !/^["'](?:vitest|@effect\/vitest|node:test)["']$/.test(tokens[fromAt + 1].text)) continue;
    if (tokens[i + 1]?.text === "*" && tokens[i + 2]?.text === "as" && tokens[i + 3]) runnerNamespaces.add(tokens[i + 3].text);
    else if (word(i + 1)) runners.add(tokens[i + 1].text);
    for (let j = i + 1; j < fromAt; j++) if (["it", "test", "describe", "suite", "layer"].includes(tokens[j].text) && !["type", "as"].includes(tokens[j - 1]?.text)) {
      const local = tokens[j + 1]?.text === "as" ? tokens[j + 2]?.text : tokens[j].text;
      if (local) (suites.has(tokens[j].text) ? suites : runners).add(local);
      if (local && tokens[j].text === "layer") layers.add(local);
    }
  }
  type Block = { from: number; to: number; open: number; suite: boolean; skipped: boolean; empty: boolean };
  const blocks: Block[] = [];
  const member = (j: number): [string, number] | undefined => {
    if (tokens[j]?.text === "." && word(j + 1)) return [tokens[j + 1].text, j + 2];
    if (tokens[j]?.text === "[" && tokens[j + 2]?.text === "]" && /^["']\w+["']$/.test(tokens[j + 1].text)) return [tokens[j + 1].text.slice(1, -1), j + 3];
    return undefined;
  };
  const argumentEnd = (from: number, end: number) => {
    for (let i = from; i < end; i++) if (tokens[i].depth === tokens[from].depth && tokens[i].text === ",") return i;
    return end;
  };
  const unwrap = (from: number, end: number): [number, number] => {
    while (from < end) {
      if (tokens[from].text === "(" && close(from) === end - 1) { from++; end--; }
      else if (tokens[end - 2]?.text === "as" && tokens[end - 1].text === "const") end -= 2;
      else break;
    }
    return [from, end];
  };
  const condition = (from: number, end: number): boolean | undefined => {
    let negate = false;
    for (;;) {
      [from, end] = unwrap(from, end);
      if (from >= end || tokens[from].text !== "!") break;
      negate = !negate;
      from++;
    }
    if (end !== from + 1 || !["true", "false"].includes(tokens[from].text)) return undefined;
    return (tokens[from].text === "true") !== negate;
  };
  const noOperation = (from: number, end: number) => {
    while (from < end && tokens[from].text === ";") from++;
    while (from < end && tokens[end - 1].text === ";") end--;
    if (tokens[from]?.text === "return") {
      from++;
      if (from >= end || tokens[from].fresh || tokens[from].text === ";") return true;
      for (let i = from; i < end; i++) if (tokens[i].depth === tokens[from].depth && tokens[i].text === ";") { end = i; break; }
    }
    [from, end] = unwrap(from, end);
    if (from >= end) return true;
    if (from + 1 === end) return /^(?:undefined|null|true|false|\d+|["'\x60].*["'\x60])$/.test(tokens[from].text);
    if (from + 2 === end) return tokens[from].text === "void" && tokens[from + 1].text === "0";
    return end - from === 5 && tokens.slice(from, end).map((t) => t.text).join("") === "Promise.resolve()";
  };
  const bodyOf = (start: number, end: number) => {
    for (let k = start; k < end; k++) {
      if (tokens[k].depth !== tokens[start].depth) continue;
      if (tokens[k].text === "=>") {
        const body = k + (tokens[k + 1]?.text === "effect" ? 2 : 1);
        return tokens[body]?.text === "{" ? [body + 1, close(body)] as const : [body, end] as const;
      }
      if (tokens[k].text === "function") {
        for (let n = k + 1; n < end; n++) if (tokens[n].depth === tokens[k].depth && tokens[n].text === "{") return [n + 1, close(n)] as const;
      }
    }
    return undefined;
  };
  const emptyHelpers = new Set<string>();
  const inactive = new Map<number, number>();
  for (const { from, to } of statements) {
    let i = from;
    while (i < to && ["export", "default", "async", "effect"].includes(tokens[i].text)) i++;
    const variable = tokens[i].text === "const" && tokens[i + 2]?.text === "=";
    if (!word(i + 1) || (!variable && tokens[i].text !== "function")) continue;
    const name = tokens[i + 1].text;
    const start = variable ? i + 3 : i;
    if (variable) {
      const receiver = tokens[start]?.text;
      const access = runnerNamespaces.has(receiver) ? member(start + 1) : undefined;
      if (runners.has(access?.[0] ?? receiver) && member(access?.[1] ?? start + 1)?.[0] === "extend") runners.add(name);
    }
    const body = bodyOf(start, to + 1);
    if (!body) continue;
    if (mentions.get(name) === 1) inactive.set(body[0], body[1]);
    if (noOperation(...body)) emptyHelpers.add(name);
  }
  const callback = (open: number, end: number) => {
    let start = argumentEnd(open + 1, end) + 1;
    let skipped = false;
    if (tokens[start]?.text === "{") {
      const limit = close(start);
      for (let i = start + 1; i < limit; i++) {
        if (tokens[i].depth === tokens[start].depth + 1 && /^(?:skip|todo)$/.test(tokens[i].text.replace(/^["']|["']$/g, "")) && tokens[i + 1]?.text === ":"
          && condition(i + 2, argumentEnd(i + 2, limit)) === true) skipped = true;
      }
      start = limit + 2;
    }
    if (start >= end) return { empty: true, skipped };
    const stop = argumentEnd(start, end);
    const body = bodyOf(start, stop);
    const empty = body ? noOperation(...body) : noOperation(start, stop) || start + 1 === stop && emptyHelpers.has(tokens[start].text);
    return { empty, skipped };
  };
  const layerRunners = new Map<string, number>();
  let inactiveUntil = -1;
  tokens.forEach((t, i) => {
    let j = i + 1;
    if (inactive.has(i)) inactiveUntil = Math.max(inactiveUntil, inactive.get(i)!);
    if (t.text === "if" && tokens[j]?.text === "(") {
      const end = close(j);
      const value = condition(j + 1, end);
      const after = tokens[end + 1]?.text === "{" ? close(end + 1) + 1 : end + 2;
      if (value === false) inactiveUntil = Math.max(inactiveUntil, after);
      if (value === true && tokens[after]?.text === "else" && tokens[after + 1]?.text === "{") inactive.set(after, close(after + 1));
    }
    if ([".", "?.", "function"].includes(tokens[i - 1]?.text)) return;
    let name = t.text;
    if (runnerNamespaces.has(name)) {
      const access = member(j);
      if (!access) return;
      [name, j] = access;
    }
    if (!runners.has(name) && !suites.has(name) && i >= (layerRunners.get(name) ?? 0)) return;
    let layered = layers.has(name);
    let suite = suites.has(name);
    const shortCircuit = i >= 2 && (i === 2 || [";", "{", "}", "("].includes(tokens[i - 3].text))
      && (tokens[i - 2].text === "false" && tokens[i - 1].text === "&&" || tokens[i - 2].text === "true" && tokens[i - 1].text === "||");
    let skipped = i < inactiveUntil || shortCircuit;
    let modifier = "";
    let to: number;
    for (;;) {
      const access = member(j);
      if (access) {
        const [method, next] = access;
        modifier = method;
        if (modifier === "skip" || modifier === "todo") skipped = true;
        if (modifier === "layer") layered = suite = true;
        if (modifier === "extend") return;
        j = next;
        if ((modifier === "each" || modifier === "for") && tokens[j]?.text.startsWith("`")) {
          if (tokens[j].text.endsWith("${")) {
            j = close(j);
            if (!tokens[j]?.text.endsWith("`")) return;
          }
          j++;
        }
        continue;
      }
      if (tokens[j]?.text === "<") {
        let depth = 1;
        while (++j < tokens.length && depth) {
          if (tokens[j].text === "<") depth++;
          else if (tokens[j].text === ">") depth--;
          else if (tokens[j].text === ";" && tokens[j].depth <= t.depth) return;
        }
      }
      if (tokens[j]?.text !== "(") return;
      to = close(j);
      if (to < 0) return;
      if (modifier === "each" || modifier === "for") {
        const [start, stop] = unwrap(j + 1, argumentEnd(j + 1, to));
        if (stop === start + 2 && tokens[start].text === "[" && tokens[start + 1].text === "]") skipped = true;
      } else if (modifier === "skipIf" || modifier === "runIf") {
        if (condition(j + 1, argumentEnd(j + 1, to)) === (modifier === "skipIf")) skipped = true;
      }
      modifier = "";
      if (tokens[to + 1]?.text !== "(" && !member(to + 1)) break;
      j = to + 1;
    }
    if (layered) {
      const param = tokens[j + 1]?.text === "(" ? j + 2 : j + 1;
      if (word(param) && ["=>", ")"].includes(tokens[param + 1]?.text)) {
        const alias = tokens[param].text;
        layerRunners.set(alias, Math.max(to, layerRunners.get(alias) ?? 0));
      }
    }
    const body = callback(j, to);
    blocks.push({ from: i, to, open: j, suite, skipped: skipped || body.skipped, empty: !suite && body.empty });
  });
  return { blocks, close, statements };
}

export type ScriptRegistration = { tokens: Tokens; blocks: ReturnType<typeof scriptTests>["blocks"] };
