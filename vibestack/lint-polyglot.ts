import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TargetLang } from "./config.ts";
import { onPath } from "./run.ts";
import { readCargoPackageName } from "./util.ts";

export interface PolyglotLintIssue {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface PolyglotLintResult {
  readonly ok: boolean;
  readonly issues: readonly PolyglotLintIssue[];
  readonly summary: string;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  "dist",
  "build",
  "out",
  "cache",
  "broadcast",
  "lib",
  ".anchor",
  "test-ledger",
  ".cache",
  ".spec-cache",
  ".turbo",
  ".studio",
  "gen",
]);

function walkFiles(baseDir: string, ext: string, relBase = "", out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      walkFiles(path.join(baseDir, entry.name), ext, relBase ? `${relBase}/${entry.name}` : entry.name, out);
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      out.push(relBase ? `${relBase}/${entry.name}` : entry.name);
    }
  }
  return out;
}

function summarize(lang: TargetLang, issues: readonly PolyglotLintIssue[]): PolyglotLintResult {
  if (issues.length === 0) {
    return { ok: true, issues, summary: `polyglot policy checks passed (${lang})` };
  }
  return {
    ok: false,
    issues,
    summary: `polyglot policy checks found ${issues.length} issue${issues.length === 1 ? "" : "s"} (${lang})`,
  };
}

const PYTHON_AST_CHECKER = String.raw`
import ast
import io
import json
import os
import re
import sys
import tokenize

PROOF_CALLS = {"Accepted", "_prove", "Valid", "Secret", "_conceal_secret", "_reveal_secret"}
SENDER_CALLS = {"authenticated", "Sender"}
SENDER_PARSERS = {"parse_sender", "decode_sender"}
REQUEST_NAMES = {"request", "req", "body", "payload", "headers", "query", "params", "form"}
CAP_TYPE_RE = re.compile(r"\b(?:Accepted|Proven|Receipt|Sender|Secret[A-Za-z0-9_]*|Valid[A-Za-z0-9_]*)\b")
AUTH_FILE_RE = re.compile(r"(?:^|/)(?:auth|[^/]+[._]auth)\.py$")
EGRESS_FILE_RE = re.compile(r"(?:^|/)(?:egress|[^/]+[._]egress)\.py$")
TEST_FILE_RE = re.compile(r"(?:^|/)tests?/")
SUBPROCESS_FUNCS = {"run", "Popen", "call", "check_call", "check_output", "getoutput", "getstatusoutput"}
LOG_METHODS = {"debug", "info", "warning", "warn", "error", "critical", "exception", "log"}
ALLOW_RE = re.compile(r"#\s*vibestack-allow\s*:\s*([a-z0-9_/-]+)\s*--\s*(.+)$", re.IGNORECASE)
WARN_COMMENT_RE = re.compile(r"\b(?:TODO|FIXME)\b")

def call_name(func):
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return None

def dotted_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = dotted_name(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    return None

def has_allow(lines, lineno, rule):
    if rule.startswith("machine/"):
        return False
    for idx in (lineno - 1, lineno - 2):
        if 0 <= idx < len(lines):
            m = ALLOW_RE.search(lines[idx])
            if m and m.group(1) == rule and m.group(2).strip():
                return True
    return False

def node_references_request(node, tainted, depth=0):
    if depth > 4 or node is None:
        return False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            if sub.id.lower() in REQUEST_NAMES or sub.id in tainted:
                return True
        elif isinstance(sub, ast.Attribute):
            if sub.attr.lower() in REQUEST_NAMES:
                return True
    return False

def collect_names(node):
    names = set()
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name):
            names.add(sub.id)
    return names

def contains_declassify_call(node):
    for sub in ast.walk(node):
        if isinstance(sub, ast.Call):
            name = call_name(sub.func)
            if name and name.startswith("declassify"):
                return True
    return False

def type_expr_has_capability(node):
    if node is None:
        return False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and CAP_TYPE_RE.search(sub.id):
            return True
        if isinstance(sub, ast.Attribute) and CAP_TYPE_RE.search(sub.attr):
            return True
        if isinstance(sub, ast.Constant) and isinstance(sub.value, str) and CAP_TYPE_RE.search(sub.value):
            return True
    return False

def check_egress_scope(stmts, rel, issues):
    released = set()

    def expr_uses_released(expr):
        if expr is None:
            return False
        if contains_declassify_call(expr):
            return True
        return bool(collect_names(expr) & released)

    def scan_call(call):
        fn = call_name(call.func)
        full = dotted_name(call.func) or ""
        is_sink_violation = (
            fn in {"print", "str", "repr"}
            or full in {"json.dumps", "builtins.print", "builtins.str", "builtins.repr"}
            or (fn == "dumps" and ("json" in full or full == "dumps"))
            or (isinstance(call.func, ast.Attribute) and fn in LOG_METHODS and (
                full.startswith("logging.") or "log" in full.lower()
            ))
        )
        if is_sink_violation:
            all_args = list(call.args) + [kw.value for kw in call.keywords]
            if any(expr_uses_released(arg) for arg in all_args):
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": call.lineno,
                    "message": f"declassified secret value must not be passed to {full or fn}",
                })

    def walk_body(body):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                check_egress_scope(stmt.body, rel, issues)
                continue
            if isinstance(stmt, ast.ClassDef):
                check_egress_scope(stmt.body, rel, issues)
                continue
            if isinstance(stmt, ast.Assign):
                if expr_uses_released(stmt.value):
                    for target in stmt.targets:
                        if isinstance(target, ast.Name):
                            released.add(target.id)
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                if expr_uses_released(stmt.value) and isinstance(stmt.target, ast.Name):
                    released.add(stmt.target.id)
            if isinstance(stmt, ast.Return) and expr_uses_released(stmt.value):
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": stmt.lineno,
                    "message": "declassified secret value must not be returned from an egress function",
                })
            if isinstance(stmt, ast.Raise) and (expr_uses_released(stmt.exc) or expr_uses_released(stmt.cause)):
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": stmt.lineno,
                    "message": "declassified secret value must not be raised in an exception",
                })
            for sub in ast.walk(stmt):
                if isinstance(sub, ast.Call):
                    scan_call(sub)
            for attr in ("body", "orelse", "finalbody"):
                child = getattr(stmt, attr, None)
                if isinstance(child, list):
                    walk_body(child)
            if isinstance(stmt, ast.Try):
                for h in stmt.handlers:
                    walk_body(h.body)

    walk_body(stmts)

def check_requests_scope(stmts, rel, issues):
    tainted = set()
    def walk_body(body):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                check_requests_scope(stmt.body, rel, issues)
                continue
            if isinstance(stmt, ast.ClassDef):
                check_requests_scope(stmt.body, rel, issues)
                continue
            if isinstance(stmt, ast.Assign):
                if node_references_request(stmt.value, tainted):
                    for target in stmt.targets:
                        if isinstance(target, ast.Name):
                            tainted.add(target.id)
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                if node_references_request(stmt.value, tainted) and isinstance(stmt.target, ast.Name):
                    tainted.add(stmt.target.id)
            for sub in ast.walk(stmt):
                if isinstance(sub, ast.Call):
                    fn = call_name(sub.func)
                    if fn in SENDER_PARSERS:
                        all_args = list(sub.args) + [kw.value for kw in sub.keywords]
                        if any(node_references_request(arg, tainted) for arg in all_args):
                            issues.append({
                                "rule": "machine/requests",
                                "file": rel,
                                "line": sub.lineno,
                                "message": f"{fn} reads a persisted sender, never request/body/headers/query input",
                            })
            for attr in ("body", "orelse", "finalbody"):
                child = getattr(stmt, attr, None)
                if isinstance(child, list):
                    walk_body(child)
            if isinstance(stmt, ast.Try):
                for h in stmt.handlers:
                    walk_body(h.body)
    walk_body(stmts)

def check_file(owner_dir, rel):
    abs_path = os.path.join(owner_dir, rel)
    issues = []
    try:
        with open(abs_path, "r", encoding="utf-8") as fh:
            source = fh.read()
    except OSError:
        return issues

    lines = source.splitlines()
    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type == tokenize.COMMENT and WARN_COMMENT_RE.search(tok.string):
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": tok.start[0],
                    "message": "TODO/FIXME comments are forbidden in checked Python code",
                })
    except tokenize.TokenError:
        pass

    try:
        tree = ast.parse(source, filename=rel)
    except SyntaxError as exc:
        issues.append({
            "rule": "python/syntax",
            "file": rel,
            "line": exc.lineno or 1,
            "message": f"Python syntax error: {exc.msg}",
        })
        return issues

    is_auth = bool(AUTH_FILE_RE.search(rel))
    is_egress = bool(EGRESS_FILE_RE.search(rel))
    is_test = bool(TEST_FILE_RE.search(rel))

    pickle_names = set()
    subprocess_names = set()
    cast_names = {"cast"}

    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if mod == "pickle":
                for alias in node.names:
                    if alias.name in {"load", "loads"}:
                        pickle_names.add(alias.asname or alias.name)
            elif mod == "subprocess":
                for alias in node.names:
                    if alias.name in SUBPROCESS_FUNCS:
                        subprocess_names.add(alias.asname or alias.name)
            elif mod == "typing":
                for alias in node.names:
                    if alias.name == "cast":
                        cast_names.add(alias.asname or alias.name)
            if is_test and (mod == "unittest.mock" or (mod == "unittest" and any(a.name == "mock" for a in node.names))):
                if not has_allow(lines, node.lineno, "python/no-mock"):
                    issues.append({
                        "rule": "python/no-mock",
                        "file": rel,
                        "line": node.lineno,
                        "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                    })
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if is_test and (alias.name == "unittest.mock" or alias.name.startswith("unittest.mock.")):
                    if not has_allow(lines, node.lineno, "python/no-mock"):
                        issues.append({
                            "rule": "python/no-mock",
                            "file": rel,
                            "line": node.lineno,
                            "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                        })

    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            issues.append({
                "rule": "python/safety",
                "file": rel,
                "line": node.lineno,
                "message": "bare 'except:' is forbidden; catch a specific exception type",
            })
        elif isinstance(node, ast.Attribute):
            if node.attr == "_Secret__value":
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": "direct access to _Secret__value is forbidden outside gen/",
                })
            if is_test and dotted_name(node) == "unittest.mock":
                if not has_allow(lines, node.lineno, "python/no-mock"):
                    issues.append({
                        "rule": "python/no-mock",
                        "file": rel,
                        "line": node.lineno,
                        "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                    })
        elif isinstance(node, ast.Call):
            fn = call_name(node.func)
            full = dotted_name(node.func) or ""

            if fn in PROOF_CALLS:
                issues.append({
                    "rule": "machine/proofs",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"only generated code in gen/ may construct or call {fn}",
                })

            if not is_auth and fn in SENDER_CALLS:
                issues.append({
                    "rule": "machine/senders",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"{fn} may only be called in auth.py or *_auth.py",
                })

            if fn and fn.startswith("declassify") and not is_egress:
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"{fn} may only be called in egress.py or *_egress.py",
                })

            if (fn in cast_names or full == "typing.cast") and len(node.args) >= 1 and type_expr_has_capability(node.args[0]):
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": "casting to a machine capability or secret type is forbidden",
                })

            if full in {"object.__setattr__", "object.__delattr__"}:
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"{full} is forbidden outside gen/",
                })

            if fn in {"getattr", "setattr", "delattr"} and len(node.args) >= 2:
                arg1 = node.args[1]
                if isinstance(arg1, ast.Constant) and arg1.value == "_Secret__value":
                    issues.append({
                        "rule": "machine/casts",
                        "file": rel,
                        "line": node.lineno,
                        "message": "reflective access to _Secret__value is forbidden outside gen/",
                    })

            if full in {"eval", "exec", "builtins.eval", "builtins.exec"}:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"{fn}() is forbidden",
                })

            if full in {"pickle.load", "pickle.loads"} or (isinstance(node.func, ast.Name) and node.func.id in pickle_names):
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "pickle.load/loads is forbidden",
                })

            is_subproc = (
                (full.startswith("subprocess.") and fn in SUBPROCESS_FUNCS)
                or (isinstance(node.func, ast.Name) and node.func.id in subprocess_names)
            )
            if is_subproc:
                for kw in node.keywords:
                    if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                        issues.append({
                            "rule": "python/safety",
                            "file": rel,
                            "line": node.lineno,
                            "message": "subprocess calls with shell=True are forbidden",
                        })

    check_requests_scope(tree.body, rel, issues)
    if is_egress:
        check_egress_scope(tree.body, rel, issues)

    seen = set()
    unique = []
    for item in issues:
        key = (item["rule"], item["file"], item["line"], item["message"])
        if key not in seen:
            seen.add(key)
            unique.append(item)
    return unique

payload = json.loads(sys.stdin.read())
owner_dir = payload["ownerDir"]
files = payload["files"]
all_issues = []
for rel in files:
    all_issues.extend(check_file(owner_dir, rel))
all_issues.sort(key=lambda item: (item["file"], item["line"], item["rule"], item["message"]))
sys.stdout.write(json.dumps(all_issues))
`;

async function lintPythonOwner(ownerDir: string): Promise<PolyglotLintResult> {
  const files = walkFiles(ownerDir, ".py");
  if (files.length === 0) return summarize("python", []);
  const pyBin = onPath("python3") ?? onPath("python");
  if (!pyBin) {
    return summarize("python", [{
      rule: "python/runtime",
      file: ".",
      line: 1,
      message: "python3 is not on PATH; cannot run Python AST policy linter",
    }]);
  }
  const output = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(pyBin, ["-c", PYTHON_AST_CHECKER], {
      cwd: ownerDir,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(JSON.stringify({ ownerDir, files }));
  });
  if (output.code !== 0) {
    return summarize("python", [{
      rule: "python/runtime",
      file: ".",
      line: 1,
      message: `Python AST linter failed: ${output.stderr.trim() || `exit ${output.code}`}`,
    }]);
  }
  const parsed = JSON.parse(output.stdout) as PolyglotLintIssue[];
  return summarize("python", parsed);
}

interface RustToken {
  readonly kind: "ident" | "punct" | "string" | "comment";
  readonly text: string;
  readonly line: number;
}

function matchRustRawString(text: string, idx: number): { hashes: number; quoteIdx: number } | undefined {
  if (text[idx] !== "r") return undefined;
  let j = idx + 1;
  while (j < text.length && text[j] === "#") j += 1;
  if (text[j] === '"') return { hashes: j - idx - 1, quoteIdx: j };
  return undefined;
}

function tokenizeRust(source: string): RustToken[] {
  const tokens: RustToken[] = [];
  let line = 1;
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      const startLine = line;
      const start = i;
      while (i < source.length && source[i] !== "\n") i += 1;
      tokens.push({ kind: "comment", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (ch === "/" && next === "*") {
      const startLine = line;
      const start = i;
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "\n") line += 1;
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      tokens.push({ kind: "comment", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r"))
      && (ch === "r" ? matchRustRawString(source, i) : matchRustRawString(source, i + 1))
    ) {
      const rawStart = ch === "r" ? matchRustRawString(source, i)! : matchRustRawString(source, i + 1)!;
      const startLine = line;
      const start = i;
      i = rawStart.quoteIdx + 1;
      const closing = `"${"#".repeat(rawStart.hashes)}`;
      while (i < source.length) {
        if (source[i] === "\n") line += 1;
        if (source.startsWith(closing, i)) {
          i += closing.length;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "string", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (ch === '"' || ((ch === "b" || ch === "c") && next === '"')) {
      const startLine = line;
      const start = i;
      i += ch === '"' ? 1 : 2;
      while (i < source.length) {
        if (source[i] === "\n") line += 1;
        if (source[i] === "\\") {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "string", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (ch === "'" || (ch === "b" && next === "'")) {
      const qIdx = ch === "'" ? i : i + 1;
      const startLine = line;
      let endIdx = -1;
      if (source[qIdx + 1] === "\\") {
        const k = qIdx + 2;
        if (source[k] === "u" && source[k + 1] === "{") {
          const close = source.indexOf("}", k + 2);
          if (close > 0 && source[close + 1] === "'") endIdx = close + 1;
        } else if (source[k] === "x" && source[k + 3] === "'") {
          endIdx = k + 3;
        } else if (source[k + 1] === "'") {
          endIdx = k + 1;
        }
      } else if (source[qIdx + 1] && source[qIdx + 1] !== "'" && source[qIdx + 1] !== "\n" && source[qIdx + 2] === "'") {
        endIdx = qIdx + 2;
      }
      if (endIdx > 0) {
        tokens.push({ kind: "string", text: source.slice(i, endIdx + 1), line: startLine });
        i = endIdx + 1;
        continue;
      }
    }

    if (/[A-Za-z_]/.test(ch)) {
      const startLine = line;
      const start = i;
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i]!)) i += 1;
      tokens.push({ kind: "ident", text: source.slice(start, i), line: startLine });
      continue;
    }

    if (ch === ":" && next === ":") {
      tokens.push({ kind: "punct", text: "::", line });
      i += 2;
      continue;
    }
    if (ch === "-" && next === ">") {
      tokens.push({ kind: "punct", text: "->", line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", text: ch, line });
    i += 1;
  }

  return tokens;
}

function findBalancedEnd(code: readonly RustToken[], openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let i = openIdx; i < code.length; i += 1) {
    const t = code[i]!.text;
    if (t === openChar) depth += 1;
    else if (t === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length - 1;
}

function parseRustLetBinding(code: readonly RustToken[], letIdx: number, limit: number): { varName: string; eqIdx: number } | undefined {
  let varName: string | undefined;
  for (let k = letIdx + 1; k < limit; k += 1) {
    const t = code[k]!;
    if (t.text === "=") return varName ? { varName, eqIdx: k } : undefined;
    if (t.text === ";") return undefined;
    if (!varName && t.kind === "ident" && t.text !== "mut") varName = t.text;
  }
  return undefined;
}

function findRustStatementEnd(code: readonly RustToken[], startIdx: number, limit: number): number {
  let semi = startIdx;
  let depth = 0;
  while (semi < limit) {
    const t = code[semi]!.text;
    if (t === "(" || t === "{" || t === "[") depth += 1;
    else if (t === ")" || t === "}" || t === "]") depth -= 1;
    else if (t === ";" && depth === 0) break;
    semi += 1;
  }
  return semi;
}

const RUST_CRATE_ROOT_RE = /(?:^|\/)src\/(?:lib|main)\.rs$|(?:^|\/)src\/bin\/[^/]+\.rs$/;
const RUST_SRC_FILE_RE = /(?:^|\/)src\//;
const RUST_TEST_FILE_RE = /(?:^|\/)tests\//;
const RUST_AUTH_FILE_RE = /(?:^|\/)(?:auth|[^/]+[._]auth)\.rs$/;
const RUST_EGRESS_FILE_RE = /(?:^|\/)(?:egress|[^/]+[._]egress)\.rs$/;
const RUST_DECLASSIFY_RE = /^declassify_to_[A-Za-z0-9_]+$/;
const RUST_FORBIDDEN_EGRESS_MACROS = new Set(["println", "eprintln", "print", "eprint", "format", "dbg"]);
const RUST_TRACING_MACROS = new Set(["trace", "debug", "info", "warn", "error", "event", "span"]);
const RUST_REQ_EXTRACTORS = new Set(["Json", "Query", "Path", "HeaderMap"]);
const RUST_REQ_IDENTS = new Set(["headers", "req", "request", "body", "payload", "query", "params"]);
const RUST_WARN_COMMENT_RE = /\b(?:TODO|FIXME)\b/;
const RUST_ALLOW_REASON_RE = /--\s*\S|reason\s*:/i;

function commentLinesByLine(tokens: readonly RustToken[]): Map<number, string[]> {
  const map = new Map<number, string[]>();
  for (const tok of tokens) {
    if (tok.kind !== "comment") continue;
    const list = map.get(tok.line) ?? [];
    list.push(tok.text);
    map.set(tok.line, list);
  }
  return map;
}

function hasReasonComment(comments: ReadonlyMap<number, string[]>, line: number): boolean {
  for (const candidate of [line, line - 1]) {
    const list = comments.get(candidate);
    if (list?.some((c) => RUST_ALLOW_REASON_RE.test(c))) return true;
  }
  return false;
}

function hasForbidUnsafeCode(code: readonly RustToken[]): boolean {
  for (let i = 0; i + 5 < code.length; i += 1) {
    if (
      code[i]!.text === "#"
      && code[i + 1]!.text === "!"
      && code[i + 2]!.text === "["
      && code[i + 3]!.text === "forbid"
      && code[i + 4]!.text === "("
    ) {
      const end = findBalancedEnd(code, i + 4, "(", ")");
      for (let k = i + 5; k < end; k += 1) {
        if (code[k]!.text === "unsafe_code") return true;
      }
    }
  }
  return false;
}

function checkRustAttributes(
  code: readonly RustToken[],
  comments: ReadonlyMap<number, string[]>,
  rel: string,
  issues: PolyglotLintIssue[],
): void {
  for (let i = 0; i + 3 < code.length; i += 1) {
    if (code[i]!.text !== "#") continue;
    const isInner = code[i + 1]!.text === "!";
    const bracketIdx = isInner ? i + 2 : i + 1;
    if (code[bracketIdx]?.text !== "[") continue;
    const bracketEnd = findBalancedEnd(code, bracketIdx, "[", "]");
    const attrName = code[bracketIdx + 1]?.text;
    if (attrName !== "allow") continue;

    const slice = code.slice(bracketIdx + 2, bracketEnd);
    const joined = slice.map((t) => t.text).join("");
    const line = code[i]!.line;
    if (/\bunsafe_code\b/.test(joined)) {
      issues.push({
        rule: "rust/unsafe",
        file: rel,
        line,
        message: "#[allow(unsafe_code)] is forbidden in src/",
      });
    }
    if (/\bclippy::(?:unwrap_used|expect_used|panic)\b/.test(joined)) {
      const hasAttrReason = /\breason\s*=/.test(joined);
      if (!hasAttrReason && !hasReasonComment(comments, line)) {
        issues.push({
          rule: "rust/hygiene",
          file: rel,
          line,
          message: "#[allow(clippy::unwrap_used|expect_used|panic)] requires a reason (reason = \"...\" or // -- <reason>)",
        });
      }
    }
  }
}

function checkRustEgressFnBody(
  code: readonly RustToken[],
  bodyStart: number,
  bodyEnd: number,
  isPubFn: boolean,
  rel: string,
  issues: PolyglotLintIssue[],
): void {
  const releasedVars = new Set<string>();

  const sliceUsesReleased = (from: number, to: number): boolean => {
    for (let k = from; k <= to; k += 1) {
      const tok = code[k]!;
      if (tok.kind === "ident" && RUST_DECLASSIFY_RE.test(tok.text) && code[k + 1]?.text === "(") return true;
      if (tok.kind === "ident" && releasedVars.has(tok.text) && code[k - 1]?.text !== ".") return true;
    }
    return false;
  };

  for (let i = bodyStart + 1; i < bodyEnd; i += 1) {
    const tok = code[i]!;
    if (tok.text === "let") {
      const binding = parseRustLetBinding(code, i, bodyEnd);
      if (binding) {
        const semi = findRustStatementEnd(code, binding.eqIdx + 1, bodyEnd);
        if (sliceUsesReleased(binding.eqIdx + 1, semi - 1)) releasedVars.add(binding.varName);
      }
    }

    if (tok.kind === "ident" && code[i + 1]?.text === "!" && (code[i + 2]?.text === "(" || code[i + 2]?.text === "[" || code[i + 2]?.text === "{")) {
      const openChar = code[i + 2]!.text;
      const closeChar = openChar === "(" ? ")" : openChar === "[" ? "]" : "}";
      const end = findBalancedEnd(code, i + 2, openChar, closeChar);
      const isForbiddenMacro = RUST_FORBIDDEN_EGRESS_MACROS.has(tok.text)
        || (RUST_TRACING_MACROS.has(tok.text) && code[i - 1]?.text === "::" && (code[i - 2]?.text === "tracing" || code[i - 2]?.text === "log"));
      if (isForbiddenMacro && sliceUsesReleased(i + 3, end - 1)) {
        issues.push({
          rule: "machine/egress",
          file: rel,
          line: tok.line,
          message: `declassified secret value must not be passed to ${tok.text}!`,
        });
      }
    }

    if (
      tok.text === "serde_json"
      && code[i + 1]?.text === "::"
      && code[i + 2]?.kind === "ident"
      && code[i + 2]!.text.startsWith("to_")
      && code[i + 3]?.text === "("
    ) {
      const end = findBalancedEnd(code, i + 3, "(", ")");
      if (sliceUsesReleased(i + 4, end - 1)) {
        issues.push({
          rule: "machine/egress",
          file: rel,
          line: tok.line,
          message: `declassified secret value must not be serialized with serde_json::${code[i + 2]!.text}`,
        });
      }
    }

    if (isPubFn && tok.text === "return") {
      const semi = findRustStatementEnd(code, i + 1, bodyEnd);
      if (sliceUsesReleased(i + 1, semi - 1)) {
        issues.push({
          rule: "machine/egress",
          file: rel,
          line: tok.line,
          message: "declassified secret value must not be returned from a pub fn",
        });
      }
    }
  }

  if (isPubFn) {
    let tailStart = bodyEnd - 1;
    let depth = 0;
    while (tailStart > bodyStart) {
      const t = code[tailStart]!.text;
      if (t === ")" || t === "}" || t === "]") depth += 1;
      else if (t === "(" || t === "{" || t === "[") depth -= 1;
      else if (t === ";" && depth === 0) break;
      tailStart -= 1;
    }
    const exprStart = tailStart + 1;
    const exprEnd = bodyEnd - 1;
    if (exprStart <= exprEnd && code[exprEnd]?.text !== ";" && code[exprStart]?.text !== "return" && sliceUsesReleased(exprStart, exprEnd)) {
      issues.push({
        rule: "machine/egress",
        file: rel,
        line: code[exprStart]!.line,
        message: "declassified secret value must not be returned from a pub fn",
      });
    }
  }
}

function checkRustRequests(code: readonly RustToken[], rel: string, issues: PolyglotLintIssue[]): void {
  const tainted = new Set<string>();
  for (let i = 0; i < code.length; i += 1) {
    const tok = code[i]!;
    if (tok.kind === "ident" && RUST_REQ_EXTRACTORS.has(tok.text) && code[i + 1]?.text === "(" && code[i + 2]?.kind === "ident") {
      tainted.add(code[i + 2]!.text);
    }
    if (tok.text === "let") {
      const binding = parseRustLetBinding(code, i, code.length);
      if (binding) {
        let semi = binding.eqIdx + 1;
        while (semi < code.length && code[semi]!.text !== ";") semi += 1;
        for (let k = binding.eqIdx + 1; k < semi; k += 1) {
          const id = code[k]!.text;
          if (RUST_REQ_EXTRACTORS.has(id) || RUST_REQ_IDENTS.has(id) || tainted.has(id)) {
            tainted.add(binding.varName);
            break;
          }
        }
      }
    }
    if (tok.text === "parse_sender" && code[i + 1]?.text === "(") {
      const end = findBalancedEnd(code, i + 1, "(", ")");
      for (let k = i + 2; k < end; k += 1) {
        const cur = code[k]!;
        if (cur.kind !== "ident") continue;
        const isExtractor = RUST_REQ_EXTRACTORS.has(cur.text);
        const isReqDot = (cur.text === "req" || cur.text === "request") && code[k + 1]?.text === ".";
        const isReqIdent = RUST_REQ_IDENTS.has(cur.text) && code[k - 1]?.text !== ".";
        const isTaintedVar = tainted.has(cur.text) && code[k - 1]?.text !== ".";
        if (isExtractor || isReqDot || isReqIdent || isTaintedVar) {
          issues.push({
            rule: "machine/requests",
            file: rel,
            line: tok.line,
            message: "parse_sender reads a persisted sender, never request/headers/body/extractor input",
          });
          break;
        }
      }
    }
  }
}

function lintRustFile(
  rel: string,
  source: string,
  ownCrates: ReadonlySet<string>,
  issues: PolyglotLintIssue[],
): void {
  const allTokens = tokenizeRust(source);
  const comments = commentLinesByLine(allTokens);
  const code = allTokens.filter((t) => t.kind !== "comment");
  const isSrc = RUST_SRC_FILE_RE.test(rel);
  const isTests = RUST_TEST_FILE_RE.test(rel);
  const isCrateRoot = RUST_CRATE_ROOT_RE.test(rel);
  const isAuth = RUST_AUTH_FILE_RE.test(rel);
  const isEgress = RUST_EGRESS_FILE_RE.test(rel);

  if (isCrateRoot && !hasForbidUnsafeCode(code)) {
    issues.push({
      rule: "rust/unsafe",
      file: rel,
      line: 1,
      message: "crate root must declare #![forbid(unsafe_code)]",
    });
  }

  if (isSrc) {
    for (const tok of allTokens) {
      if (tok.kind === "comment" && RUST_WARN_COMMENT_RE.test(tok.text)) {
        issues.push({
          rule: "rust/hygiene",
          file: rel,
          line: tok.line,
          message: "TODO/FIXME comments are forbidden in src/",
        });
      }
    }
    checkRustAttributes(code, comments, rel, issues);
  }

  const localModules = new Set<string>();
  for (let i = 0; i + 1 < code.length; i += 1) {
    if (code[i]!.text === "mod" && code[i + 1]?.kind === "ident") {
      localModules.add(code[i + 1]!.text);
    }
    if (code[i]!.text === "use" && code[i + 1]?.kind === "ident" && (code[i + 1]!.text === "crate" || code[i + 1]!.text === "self" || code[i + 1]!.text === "super" || ownCrates.has(code[i + 1]!.text))) {
      for (let k = i + 2; k < code.length && code[k]!.text !== ";"; k += 1) {
        if (code[k]!.kind === "ident" && code[k]!.text.endsWith("_machine")) localModules.add(code[k]!.text);
      }
    }
  }

  for (let i = 0; i < code.length; i += 1) {
    const tok = code[i]!;

    if (isSrc) {
      if (tok.text === "unsafe" && ["{", "fn", "impl", "trait"].includes(code[i + 1]?.text ?? "")) {
        issues.push({
          rule: "rust/unsafe",
          file: rel,
          line: tok.line,
          message: `unsafe ${code[i + 1]!.text} is forbidden in src/`,
        });
      }
      if (
        tok.text === "transmute"
        && ((code[i - 1]?.text === "::" && code[i - 2]?.text === "mem") || code[i + 1]?.text === "(" || code[i + 1]?.text === "::")
      ) {
        issues.push({
          rule: "rust/unsafe",
          file: rel,
          line: tok.line,
          message: "std::mem::transmute is forbidden in src/",
        });
      }
      if ((tok.text === "todo" || tok.text === "unimplemented" || tok.text === "dbg") && code[i + 1]?.text === "!") {
        issues.push({
          rule: "rust/hygiene",
          file: rel,
          line: tok.line,
          message: `${tok.text}!() is forbidden in src/`,
        });
      }
    }

    if (!isTests && !isAuth && tok.text === "authenticated" && code[i + 1]?.text === "(") {
      issues.push({
        rule: "machine/senders",
        file: rel,
        line: tok.line,
        message: "authenticated() may only be called in auth.rs or *.auth.rs",
      });
    }

    if (!isEgress && tok.kind === "ident" && RUST_DECLASSIFY_RE.test(tok.text) && code[i + 1]?.text === "(") {
      issues.push({
        rule: "machine/egress",
        file: rel,
        line: tok.line,
        message: `${tok.text}() may only be called in egress.rs or *.egress.rs`,
      });
    }

    if ((tok.text === "use" || (tok.text === "extern" && code[i + 1]?.text === "crate")) && i + 1 < code.length) {
      const crateIdx = tok.text === "use" ? i + 1 : i + 2;
      const crateTok = code[crateIdx];
      if (
        crateTok?.kind === "ident"
        && crateTok.text.endsWith("_machine")
        && !ownCrates.has(crateTok.text)
      ) {
        issues.push({
          rule: "machine/own",
          file: rel,
          line: crateTok.line,
          message: `cannot import another owner's machine crate '${crateTok.text}'`,
        });
      }
    } else if (
      tok.kind === "ident"
      && tok.text.endsWith("_machine")
      && code[i + 1]?.text === "::"
      && code[i - 1]?.text !== "::"
      && code[i - 1]?.text !== "."
      && code[i - 1]?.text !== "use"
      && !ownCrates.has(tok.text)
      && !localModules.has(tok.text)
    ) {
      issues.push({
        rule: "machine/own",
        file: rel,
        line: tok.line,
        message: `cannot import another owner's machine crate '${tok.text}'`,
      });
    }

    if (isEgress && tok.text === "fn" && code[i + 1]?.kind === "ident") {
      let isPubFn = false;
      for (let back = i - 1; back >= Math.max(0, i - 6); back -= 1) {
        const prev = code[back]!.text;
        if (prev === "pub") { isPubFn = true; break; }
        if (prev === ";" || prev === "}" || prev === "{") break;
      }
      let braceIdx = -1;
      for (let k = i + 2; k < code.length; k += 1) {
        if (code[k]!.text === "{") { braceIdx = k; break; }
        if (code[k]!.text === ";") break;
      }
      if (braceIdx > 0) {
        const bodyEnd = findBalancedEnd(code, braceIdx, "{", "}");
        checkRustEgressFnBody(code, braceIdx, bodyEnd, isPubFn, rel, issues);
      }
    }
  }

  checkRustRequests(code, rel, issues);
}

function lintRustOwner(ownerDir: string, lang: "rust" | "solana"): PolyglotLintResult {
  const files = walkFiles(ownerDir, ".rs");
  if (files.length === 0) return summarize(lang, []);
  const ownCrates = new Set<string>();
  const ownerPkg = readCargoPackageName(path.join(ownerDir, "Cargo.toml"));
  const genPkg = readCargoPackageName(path.join(ownerDir, "gen", "Cargo.toml"));
  if (ownerPkg) ownCrates.add(ownerPkg);
  if (genPkg) ownCrates.add(genPkg);

  const issues: PolyglotLintIssue[] = [];
  for (const rel of files) {
    const source = fs.readFileSync(path.join(ownerDir, rel), "utf8");
    lintRustFile(rel, source, ownCrates, issues);
  }
  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return summarize(lang, issues);
}

function tokenizeSolidity(source: string): { codeLines: string[]; commentLines: Map<number, string[]> } {
  const rawLines = source.split(/\r?\n/);
  const codeLines: string[] = [];
  const commentLines = new Map<number, string[]>();
  const addComment = (lineNo: number, text: string) => {
    const list = commentLines.get(lineNo) ?? [];
    list.push(text);
    commentLines.set(lineNo, list);
  };
  let inBlock = false;
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    const raw = rawLines[idx]!;
    let out = "";
    let quote: '"' | "'" | undefined;
    let escaped = false;
    let blockStart = inBlock ? 0 : -1;

    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      const next = raw[i + 1];
      if (inBlock) {
        if (ch === "*" && next === "/") {
          addComment(lineNo, raw.slice(blockStart, i + 2));
          inBlock = false;
          blockStart = -1;
          i += 1;
          out += " ";
        }
        continue;
      }
      if (quote) {
        if (escaped) { escaped = false; continue; }
        if (ch === "\\") { escaped = true; continue; }
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === "/" && next === "/") {
        addComment(lineNo, raw.slice(i));
        break;
      }
      if (ch === "/" && next === "*") {
        inBlock = true;
        blockStart = i;
        i += 1;
        out += " ";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        out += " ";
        continue;
      }
      out += ch;
    }
    if (inBlock && blockStart >= 0) {
      addComment(lineNo, raw.slice(blockStart));
    }
    codeLines.push(out);
  }
  return { codeLines, commentLines };
}

function lintSolidityOwner(ownerDir: string): PolyglotLintResult {
  const srcDir = path.join(ownerDir, "src");
  const files = fs.existsSync(srcDir) ? walkFiles(srcDir, ".sol", "src") : [];
  if (files.length === 0) return summarize("solidity", []);

  const issues: PolyglotLintIssue[] = [];
  for (const rel of files) {
    const source = fs.readFileSync(path.join(ownerDir, rel), "utf8");
    const { codeLines, commentLines } = tokenizeSolidity(source);

    for (const [lineNo, list] of commentLines) {
      if (list.some((c) => RUST_WARN_COMMENT_RE.test(c))) {
        issues.push({
          rule: "solidity/hygiene",
          file: rel,
          line: lineNo,
          message: "TODO/FIXME comments are forbidden in src/",
        });
      }
    }

    for (let i = 0; i < codeLines.length; i += 1) {
      const lineNo = i + 1;
      const line = codeLines[i]!;
      if (/\btx\s*\.\s*origin\b/.test(line)) {
        issues.push({
          rule: "solidity/tx-origin",
          file: rel,
          line: lineNo,
          message: "tx.origin is forbidden in src/; authenticate via msg.sender",
        });
      }
      if (/\bselfdestruct\s*\(/.test(line)) {
        issues.push({
          rule: "solidity/selfdestruct",
          file: rel,
          line: lineNo,
          message: "selfdestruct is forbidden in src/",
        });
      }
      if (/\bsuicide\s*\(/.test(line)) {
        issues.push({
          rule: "solidity/suicide",
          file: rel,
          line: lineNo,
          message: "suicide is forbidden in src/",
        });
      }
      if (/\.\s*delegatecall\s*\(/.test(line)) {
        const hasAudit = [lineNo, lineNo - 1].some((ln) =>
          (commentLines.get(ln) ?? []).some((c) => /@audit\b/.test(c)));
        if (!hasAudit) {
          issues.push({
            rule: "solidity/delegatecall",
            file: rel,
            line: lineNo,
            message: "delegatecall requires an explicit @audit annotation comment",
          });
        }
      }
    }
  }
  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  return summarize("solidity", issues);
}

/** Fast, zero-external-dependency static policy linter for Rust, Solana, Python, and Solidity owners. */
export async function lintPolyglotOwner(ownerDir: string, lang: TargetLang): Promise<PolyglotLintResult> {
  if (!fs.existsSync(ownerDir)) {
    return summarize(lang, []);
  }
  switch (lang) {
    case "python":
      return lintPythonOwner(ownerDir);
    case "rust":
    case "solana":
      return lintRustOwner(ownerDir, lang);
    case "solidity":
      return lintSolidityOwner(ownerDir);
    case "vibelang":
    case "ts":
    case "swift":
    case "kotlin":
    case "specs-only":
      return { ok: true, issues: [], summary: `no polyglot policy rules for ${lang}` };
  }
}

/** Run `lintPolyglotOwner` and convert any failures into a target stage outcome. */
export async function policyLintStageFailure(
  ownerDir: string,
  lang: TargetLang,
): Promise<{ readonly ok: false; readonly summary: string; readonly detail: string; readonly cacheable: false } | undefined> {
  const policy = await lintPolyglotOwner(ownerDir, lang);
  if (policy.ok) return undefined;
  return {
    ok: false,
    summary: policy.summary,
    detail: policy.issues.map((i) => `${i.file}:${i.line} [${i.rule}] ${i.message}`).join("\n"),
    cacheable: false,
  };
}
