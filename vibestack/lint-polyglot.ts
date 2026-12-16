import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TargetLang } from "./config.ts";
import { onPath } from "./run.ts";
import { discoverCargoWorkspaceMembers, readCargoPackageName } from "./util.ts";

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
  ".anchor",
  "test-ledger",
  ".cache",
  ".spec-cache",
  ".turbo",
  ".studio",
  "gen",
]);

const SOLIDITY_SKIP_DIRS = new Set(["lib"]);
const MAX_FUNCTION_LINES = 250;
const WARN_COMMENT_RE = /\b(?:TODO|FIXME|LEGACY|DEPRECATED)\b(?!\s*!)/i;
const REASON_SUFFIX_RE = /--\s*\S/;
const SECRET_ENV_KEY_RE = /(?:SECRET|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|API_KEY|TOKEN|AUTH)/i;
const SQL_KEYWORD_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|WITH)\b/i;

function walkFiles(
  baseDir: string,
  ext: string,
  relBase = "",
  out: string[] = [],
  extraSkipDirs?: ReadonlySet<string>,
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || extraSkipDirs?.has(entry.name) || entry.name.startsWith(".")) continue;
      walkFiles(
        path.join(baseDir, entry.name),
        ext,
        relBase ? `${relBase}/${entry.name}` : entry.name,
        out,
        extraSkipDirs,
      );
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

function sortIssues(issues: PolyglotLintIssue[]): void {
  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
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
SECRET_TYPE_RE = re.compile(r"\bSecret[A-Za-z0-9_]*\b")
AUTH_FILE_RE = re.compile(r"(?:^|/)(?:auth|[^/]+[._]auth)\.py$")
EGRESS_FILE_RE = re.compile(r"(?:^|/)(?:egress|[^/]+[._]egress)\.py$")
TEST_FILE_RE = re.compile(r"(?:^|/)tests?/|(?:^|/)test_[^/]+\.py$|_test\.py$")
EMULATOR_FILE_RE = re.compile(r"(?:^|/)emulators/")
SUBPROCESS_FUNCS = {"run", "Popen", "call", "check_call", "check_output", "getoutput", "getstatusoutput"}
SUBPROCESS_ALWAYS_SHELL = {"getoutput", "getstatusoutput"}
OS_SHELL_FUNCS = {"system", "popen"}
MARSHAL_FUNCS = {"load", "loads"}
SAFE_YAML_LOADERS = {"SafeLoader", "CSafeLoader", "BaseLoader", "CBaseLoader"}
CTYPES_UNSAFE_FUNCS = {
    "memmove", "memset", "cast", "string_at", "wstring_at",
    "CDLL", "PyDLL", "WinDLL", "OleDLL", "CFUNCTYPE",
    "POINTER", "pointer", "addressof", "c_void_p",
}
LOG_METHODS = {"debug", "info", "warning", "warn", "error", "critical", "exception", "log"}
SQL_EXEC_METHODS = {"execute", "executemany", "executescript"}
SQL_KEYWORD_RE = re.compile(r"\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|WITH)\b", re.IGNORECASE)
SECRET_ENV_RE = re.compile(r"(?:SECRET|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|API_KEY|TOKEN|AUTH)", re.IGNORECASE)
ALLOW_RE = re.compile(r"#\s*vibestack-allow\s*:\s*([a-z0-9_/-]+)\s*--\s*(.+)$", re.IGNORECASE)
WARN_COMMENT_RE = re.compile(r"\b(?:TODO|FIXME|LEGACY|DEPRECATED)\b", re.IGNORECASE)
SPEC_CITATION_RE = re.compile(r"^#\s*(?:[A-Za-z0-9_./-]+\.md\b|spec/)")
CODING_COOKIE_RE = re.compile(r"^#.*coding[:=]\s*[-\w.]+")
DIRECTIVE_RE = re.compile(
    r"^#\s*(noqa|type\s*:\s*ignore|pyright\s*:\s*ignore|ty\s*:\s*ignore|nosec|pylint\s*:\s*disable)\b(.*)$",
    re.IGNORECASE,
)
SAFE_TOOL_DIRECTIVE_RE = re.compile(
    r"^#\s*(?:pragma\s*:\s*no\s*cover|fmt\s*:\s*(?:off|on|skip)|isort\s*:\s*|vibestack-allow\s*:|mypy\s*:)",
    re.IGNORECASE,
)
FORBIDDEN_PY_DISABLE_RE = re.compile(
    r"\b(?:S\d+|B\d+|T20\d*|python/[a-z0-9_-]+|machine/[a-z0-9_-]+|reportPrivateUsage|reportUnnecessaryCast)\b",
    re.IGNORECASE,
)
REASON_RE = re.compile(r"--\s*\S")
TRY_NODES = (ast.Try, ast.TryStar) if hasattr(ast, "TryStar") else (ast.Try,)
MATCH_NODE = getattr(ast, "Match", None)
MAX_FUNC_LINES = 250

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

def build_alias_maps(tree):
    mod_aliases = {}
    sym_aliases = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                bound = alias.asname or alias.name.split(".")[0]
                if alias.asname:
                    mod_aliases[alias.asname] = alias.name
                else:
                    mod_aliases[bound] = bound
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            for alias in node.names:
                if alias.name == "*":
                    continue
                bound = alias.asname or alias.name
                sym_aliases[bound] = (mod, alias.name)
    return mod_aliases, sym_aliases

def resolve_expr_target(node, mod_aliases, sym_aliases):
    if isinstance(node, ast.Name):
        if node.id in sym_aliases:
            mod, sym = sym_aliases[node.id]
            full = f"{mod}.{sym}" if mod else sym
            return mod, sym, full
        if node.id in mod_aliases:
            return mod_aliases[node.id], node.id, mod_aliases[node.id]
        return "", node.id, node.id
    raw = dotted_name(node)
    if not raw:
        return "", call_name(node) or "", ""
    parts = raw.split(".")
    head = parts[0]
    tail = parts[1:]
    if head in sym_aliases:
        mod, sym = sym_aliases[head]
        prefix = f"{mod}.{sym}" if mod else sym
        resolved = ".".join([prefix, *tail]) if tail else prefix
        rparts = resolved.split(".")
        return ".".join(rparts[:-1]), rparts[-1], resolved
    if head in mod_aliases:
        resolved = ".".join([mod_aliases[head], *tail]) if tail else mod_aliases[head]
        rparts = resolved.split(".")
        return ".".join(rparts[:-1]), rparts[-1], resolved
    return ".".join(parts[:-1]), parts[-1], raw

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

def contains_declassify_call(node, mod_aliases, sym_aliases):
    for sub in ast.walk(node):
        if isinstance(sub, ast.Call):
            _mod, sym, _full = resolve_expr_target(sub.func, mod_aliases, sym_aliases)
            if sym and sym.startswith("declassify"):
                return True
    return False

def type_expr_has_pattern(node, pattern):
    if node is None:
        return False
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and pattern.search(sub.id):
            return True
        if isinstance(sub, ast.Attribute) and pattern.search(sub.attr):
            return True
        if isinstance(sub, ast.Constant) and isinstance(sub.value, str) and pattern.search(sub.value):
            return True
    return False

def type_expr_has_capability(node):
    return type_expr_has_pattern(node, CAP_TYPE_RE)

def expr_is_capability(node, cap_vars):
    if node is None:
        return False
    if type_expr_has_capability(node):
        return True
    for sub in ast.walk(node):
        if isinstance(sub, ast.Name) and sub.id in cap_vars:
            return True
    return False

def value_produces_capability(val, cap_vars, mod_aliases, sym_aliases):
    if val is None:
        return False
    if isinstance(val, ast.Call):
        _mod, fn, _full = resolve_expr_target(val.func, mod_aliases, sym_aliases)
        if fn in PROOF_CALLS or fn in SENDER_CALLS or fn in SENDER_PARSERS or (fn and CAP_TYPE_RE.search(fn)):
            return True
        if type_expr_has_capability(val.func):
            return True
    if isinstance(val, ast.Name) and val.id in cap_vars:
        return True
    return False

def target_mutates_cap_dict(target, cap_vars):
    if isinstance(target, ast.Subscript):
        if isinstance(target.value, ast.Attribute) and target.value.attr == "__dict__" and expr_is_capability(target.value.value, cap_vars):
            return True
        if isinstance(target.value, ast.Call) and call_name(target.value.func) == "vars" and len(target.value.args) >= 1 and expr_is_capability(target.value.args[0], cap_vars):
            return True
    if isinstance(target, ast.Attribute) and target.attr == "__dict__" and expr_is_capability(target.value, cap_vars):
        return True
    return False

def walk_child_blocks(stmt, walk_fn):
    for attr in ("body", "orelse", "finalbody"):
        child = getattr(stmt, attr, None)
        if isinstance(child, list):
            walk_fn(child)
    if isinstance(stmt, TRY_NODES):
        for h in stmt.handlers:
            walk_fn(h.body)
    if MATCH_NODE is not None and isinstance(stmt, MATCH_NODE):
        for case in stmt.cases:
            walk_fn(case.body)

def check_egress_scope(stmts, rel, issues, mod_aliases, sym_aliases):
    released = set()
    escaped_scopes = set()
    for s in stmts:
        if isinstance(s, (ast.Global, ast.Nonlocal)):
            escaped_scopes.update(s.names)

    def expr_carries_released(expr):
        if expr is None:
            return False
        if isinstance(expr, ast.Name):
            return expr.id in released
        if isinstance(expr, ast.Await):
            return expr_carries_released(expr.value)
        if isinstance(expr, ast.Call):
            _m, fn, _f = resolve_expr_target(expr.func, mod_aliases, sym_aliases)
            if fn and fn.startswith("declassify"):
                return True
            if isinstance(expr.func, ast.Attribute) and expr_carries_released(expr.func.value):
                return True
            if fn in {"str", "repr", "bytes", "bytearray", "format", "dict", "list", "tuple", "set"}:
                return any(expr_carries_released(a) for a in expr.args)
            return False
        if isinstance(expr, ast.JoinedStr):
            return any(isinstance(v, ast.FormattedValue) and expr_carries_released(v.value) for v in expr.values)
        if isinstance(expr, ast.BinOp):
            return expr_carries_released(expr.left) or expr_carries_released(expr.right)
        if isinstance(expr, (ast.List, ast.Tuple, ast.Set)):
            return any(expr_carries_released(e) for e in expr.elts)
        if isinstance(expr, ast.Dict):
            return any(expr_carries_released(k) or expr_carries_released(v) for k, v in zip(expr.keys, expr.values))
        if isinstance(expr, ast.Subscript):
            return expr_carries_released(expr.value)
        if isinstance(expr, ast.Attribute):
            return expr_carries_released(expr.value)
        if isinstance(expr, ast.IfExp):
            return expr_carries_released(expr.body) or expr_carries_released(expr.orelse)
        return False

    def expr_uses_released(expr):
        if expr is None:
            return False
        if contains_declassify_call(expr, mod_aliases, sym_aliases):
            return True
        return bool(collect_names(expr) & released)

    def scan_call(call):
        mod, fn, full = resolve_expr_target(call.func, mod_aliases, sym_aliases)
        is_sink_violation = (
            fn in {"print", "str", "repr", "write_text", "write_bytes"}
            or full in {
                "json.dumps", "builtins.print", "builtins.str", "builtins.repr",
                "sys.stdout.write", "sys.stderr.write",
                "sys.stdout.writelines", "sys.stderr.writelines",
            }
            or (fn == "dumps" and ("json" in full or full == "dumps"))
            or (isinstance(call.func, ast.Attribute) and fn in {"write", "writelines"})
            or (fn in LOG_METHODS and (mod == "logging" or "log" in full.lower()))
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

    def check_assign_target(target, lineno):
        if isinstance(target, ast.Name):
            if target.id in escaped_scopes:
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": lineno,
                    "message": f"declassified secret value must not be stored in global/nonlocal '{target.id}'",
                })
            else:
                released.add(target.id)
        elif isinstance(target, (ast.Attribute, ast.Subscript)):
            issues.append({
                "rule": "machine/egress",
                "file": rel,
                "line": lineno,
                "message": "declassified secret value must not be stored on an attribute or container",
            })
        elif isinstance(target, (ast.Tuple, ast.List)):
            for elt in target.elts:
                check_assign_target(elt, lineno)

    def walk_body(body):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                check_egress_scope(stmt.body, rel, issues, mod_aliases, sym_aliases)
                continue
            if isinstance(stmt, (ast.Global, ast.Nonlocal)):
                escaped_scopes.update(stmt.names)
                continue
            if isinstance(stmt, ast.Assign):
                if expr_carries_released(stmt.value):
                    for target in stmt.targets:
                        check_assign_target(target, stmt.lineno)
            elif isinstance(stmt, ast.AnnAssign) and stmt.value is not None:
                if expr_carries_released(stmt.value):
                    check_assign_target(stmt.target, stmt.lineno)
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
                elif isinstance(sub, (ast.Yield, ast.YieldFrom)) and expr_uses_released(sub.value):
                    issues.append({
                        "rule": "machine/egress",
                        "file": rel,
                        "line": sub.lineno,
                        "message": "declassified secret value must not be yielded from an egress function",
                    })
            walk_child_blocks(stmt, walk_body)

    walk_body(stmts)

def check_requests_scope(stmts, rel, issues, mod_aliases, sym_aliases):
    tainted = set()
    def walk_body(body):
        for stmt in body:
            if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                check_requests_scope(stmt.body, rel, issues, mod_aliases, sym_aliases)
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
                    _mod, fn, _full = resolve_expr_target(sub.func, mod_aliases, sym_aliases)
                    if fn in SENDER_PARSERS:
                        all_args = list(sub.args) + [kw.value for kw in sub.keywords]
                        if any(node_references_request(arg, tainted) for arg in all_args):
                            issues.append({
                                "rule": "machine/requests",
                                "file": rel,
                                "line": sub.lineno,
                                "message": f"{fn} reads a persisted sender, never request/body/headers/query input",
                            })
            walk_child_blocks(stmt, walk_body)
    walk_body(stmts)

def check_comments_and_directives(source, rel, issues):
    try:
        for tok in tokenize.generate_tokens(io.StringIO(source).readline):
            if tok.type != tokenize.COMMENT:
                continue
            text = tok.string
            lineno = tok.start[0]
            if WARN_COMMENT_RE.search(text):
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": lineno,
                    "message": "TODO/FIXME/LEGACY/DEPRECATED comments are forbidden in checked Python code",
                })
                continue
            if lineno == 1 and text.startswith("#!"):
                continue
            if lineno <= 2 and CODING_COOKIE_RE.match(text):
                continue
            if SPEC_CITATION_RE.match(text):
                continue
            m = DIRECTIVE_RE.match(text)
            if m:
                kind = m.group(1)
                rest = m.group(2).strip()
                before_reason = rest.split("--", 1)[0].strip()
                has_code = bool(re.search(r"[:=\[\s][A-Za-z0-9_/-]+", before_reason) or re.match(r"^[A-Za-z0-9_/-]+", before_reason))
                if not has_code:
                    issues.append({
                        "rule": "python/disable-directives",
                        "file": rel,
                        "line": lineno,
                        "message": f"bare '# {kind}' without specific rule code(s) and '-- <reason>' is forbidden",
                    })
                elif FORBIDDEN_PY_DISABLE_RE.search(before_reason):
                    issues.append({
                        "rule": "python/disable-directives",
                        "file": rel,
                        "line": lineno,
                        "message": f"suppressing security/policy lint in '# {kind}' is forbidden",
                    })
                elif not REASON_RE.search(rest):
                    issues.append({
                        "rule": "python/disable-directives",
                        "file": rel,
                        "line": lineno,
                        "message": f"'# {kind}' directive requires an explicit '-- <reason>'",
                    })
                continue
            if SAFE_TOOL_DIRECTIVE_RE.match(text) or re.match(r"^# ?@[ \t]*(?:requires|ensures)\b", text):
                continue
            issues.append({
                "rule": "python/comments",
                "file": rel,
                "line": lineno,
                "message": "stray comment is forbidden; only spec citations and governed tool directives are allowed",
            })
    except tokenize.TokenError:
        pass

def local_module_exists(owner_dir, parts):
    rel_py = os.path.join(*parts) + ".py"
    rel_init = os.path.join(*parts, "__init__.py")
    for base in (owner_dir, os.path.join(owner_dir, "src")):
        if os.path.isfile(os.path.join(base, rel_py)) or os.path.isfile(os.path.join(base, rel_init)):
            return True
    return False

def is_literal_zero(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool) and node.value == 0

def is_nonempty_str_const(node):
    return isinstance(node, ast.Constant) and isinstance(node.value, str) and len(node.value) > 0

def is_secret_env_lookup(node, mod_aliases, sym_aliases):
    if not isinstance(node, ast.Call):
        return False, False
    mod, fn, full = resolve_expr_target(node.func, mod_aliases, sym_aliases)
    is_env_get = (full in {"os.environ.get", "os.getenv"} or (mod == "os" and fn == "getenv") or (mod == "os.environ" and fn == "get"))
    if not is_env_get or len(node.args) < 1:
        return False, False
    key_arg = node.args[0]
    if not (isinstance(key_arg, ast.Constant) and isinstance(key_arg.value, str) and SECRET_ENV_RE.search(key_arg.value)):
        return False, False
    default_node = node.args[1] if len(node.args) >= 2 else None
    if default_node is None:
        for kw in node.keywords:
            if kw.arg == "default":
                default_node = kw.value
                break
    return True, is_nonempty_str_const(default_node)

def expr_is_dynamic_sql(node, dynamic_sql_vars):
    if node is None:
        return False
    if isinstance(node, ast.Name) and node.id in dynamic_sql_vars:
        return True
    if isinstance(node, ast.JoinedStr):
        return any(isinstance(v, ast.Constant) and isinstance(v.value, str) and SQL_KEYWORD_RE.search(v.value) for v in node.values)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == "format":
        if isinstance(node.func.value, ast.Constant) and isinstance(node.func.value.value, str) and SQL_KEYWORD_RE.search(node.func.value.value):
            return True
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod):
        if isinstance(node.left, ast.Constant) and isinstance(node.left.value, str) and SQL_KEYWORD_RE.search(node.left.value):
            return True
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        for sub in ast.walk(node):
            if isinstance(sub, ast.Constant) and isinstance(sub.value, str) and SQL_KEYWORD_RE.search(sub.value):
                return True
    return False

def count_code_lines(lines, start_line, end_line):
    count = 0
    for idx in range(max(0, start_line - 1), min(len(lines), end_line)):
        stripped = lines[idx].strip()
        if stripped and not stripped.startswith("#"):
            count += 1
    return count

def check_file(owner_dir, rel, own_machines, local_pkgs):
    abs_path = os.path.join(owner_dir, rel)
    issues = []
    try:
        with open(abs_path, "r", encoding="utf-8") as fh:
            source = fh.read()
    except OSError:
        return issues

    lines = source.splitlines()
    check_comments_and_directives(source, rel, issues)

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
    is_emulator = bool(EMULATOR_FILE_RE.search(rel))
    is_prod_src = not is_test and not is_emulator

    mod_aliases, sym_aliases = build_alias_maps(tree)
    cap_vars = set()
    secret_vars = set()
    dynamic_sql_vars = set()
    local_mod_bindings = set()

    def check_machine_own_parts(parts, lineno, target_label):
        if not parts:
            return
        if parts[0] == "gen" and len(parts) == 2 and parts[1].endswith("_machine"):
            if own_machines and parts[1] not in own_machines:
                issues.append({
                    "rule": "machine/own",
                    "file": rel,
                    "line": lineno,
                    "message": f"cannot import another owner's machine module '{target_label}'",
                })
            return
        if parts[0] in local_pkgs and local_module_exists(owner_dir, parts):
            return
        issues.append({
            "rule": "machine/own",
            "file": rel,
            "line": lineno,
            "message": f"cannot import another owner's machine module '{target_label}'",
        })

    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            mod_parts = mod.split(".") if mod else []
            if mod_parts and mod_parts[0] in local_pkgs and mod_parts[0] != "gen":
                for alias in node.names:
                    local_mod_bindings.add(alias.asname or alias.name)
            if is_prod_src and (mod == "emulators" or mod.startswith("emulators.")):
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "importing emulators from src/ is forbidden; use emulators only in tests or startup wiring",
                })
            if node.level == 0:
                if any(p.endswith("_machine") for p in mod_parts):
                    check_machine_own_parts(mod_parts, node.lineno, mod)
                else:
                    for alias in node.names:
                        if alias.name.endswith("_machine"):
                            full_parts = [*mod_parts, alias.name]
                            check_machine_own_parts(full_parts, node.lineno, ".".join(full_parts))
            if is_test and (mod == "unittest.mock" or (mod == "unittest" and any(a.name == "mock" for a in node.names))):
                if not has_allow(lines, node.lineno, "python/no-mock"):
                    issues.append({
                        "rule": "python/no-mock",
                        "file": rel,
                        "line": node.lineno,
                        "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                    })
            if is_test and mod in {"pytest_mock", "syrupy", "snapshottest"}:
                issues.append({
                    "rule": "python/test-hygiene",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"'{mod}' mocking/snapshot plugin is forbidden in tests",
                })
        elif isinstance(node, ast.Import):
            for alias in node.names:
                parts = alias.name.split(".")
                if parts[0] in local_pkgs and parts[0] != "gen":
                    local_mod_bindings.add(alias.asname or parts[0])
                if is_prod_src and (alias.name == "emulators" or alias.name.startswith("emulators.")):
                    issues.append({
                        "rule": "python/safety",
                        "file": rel,
                        "line": node.lineno,
                        "message": "importing emulators from src/ is forbidden; use emulators only in tests or startup wiring",
                    })
                if any(p.endswith("_machine") for p in parts):
                    check_machine_own_parts(parts, node.lineno, alias.name)
                if is_test and (alias.name == "unittest.mock" or alias.name.startswith("unittest.mock.")):
                    if not has_allow(lines, node.lineno, "python/no-mock"):
                        issues.append({
                            "rule": "python/no-mock",
                            "file": rel,
                            "line": node.lineno,
                            "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                        })
                if is_test and alias.name in {"pytest_mock", "syrupy", "snapshottest"}:
                    issues.append({
                        "rule": "python/test-hygiene",
                        "file": rel,
                        "line": node.lineno,
                        "message": f"'{alias.name}' mocking/snapshot plugin is forbidden in tests",
                    })

    for _ in range(2):
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                all_args = list(node.args.posonlyargs) + list(node.args.args) + list(node.args.kwonlyargs)
                if node.args.vararg is not None:
                    all_args.append(node.args.vararg)
                if node.args.kwarg is not None:
                    all_args.append(node.args.kwarg)
                for arg in all_args:
                    if type_expr_has_capability(arg.annotation):
                        cap_vars.add(arg.arg)
                    if type_expr_has_pattern(arg.annotation, SECRET_TYPE_RE):
                        secret_vars.add(arg.arg)
            elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
                if type_expr_has_capability(node.annotation) or value_produces_capability(node.value, cap_vars, mod_aliases, sym_aliases):
                    cap_vars.add(node.target.id)
                if type_expr_has_pattern(node.annotation, SECRET_TYPE_RE):
                    secret_vars.add(node.target.id)
                if expr_is_dynamic_sql(node.value, dynamic_sql_vars):
                    dynamic_sql_vars.add(node.target.id)
            elif isinstance(node, ast.Assign):
                if value_produces_capability(node.value, cap_vars, mod_aliases, sym_aliases):
                    for target in node.targets:
                        if isinstance(target, ast.Name):
                            cap_vars.add(target.id)
                if isinstance(node.value, ast.Name) and node.value.id in secret_vars:
                    for target in node.targets:
                        if isinstance(target, ast.Name):
                            secret_vars.add(target.id)
                if expr_is_dynamic_sql(node.value, dynamic_sql_vars):
                    for target in node.targets:
                        if isinstance(target, ast.Name):
                            dynamic_sql_vars.add(target.id)

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if is_prod_src:
                end_ln = getattr(node, "end_lineno", node.lineno) or node.lineno
                if count_code_lines(lines, node.lineno, end_ln) > MAX_FUNC_LINES:
                    issues.append({
                        "rule": "python/safety",
                        "file": rel,
                        "line": node.lineno,
                        "message": f"function '{node.name}' exceeds {MAX_FUNC_LINES} lines",
                    })
                for default_val in list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]:
                    if isinstance(default_val, (ast.List, ast.Dict, ast.Set)):
                        issues.append({
                            "rule": "python/safety",
                            "file": rel,
                            "line": default_val.lineno,
                            "message": f"mutable default argument in '{node.name}' is forbidden; use None",
                        })
            if is_test:
                arg_names = {a.arg for a in node.args.args + node.args.kwonlyargs}
                if "mocker" in arg_names:
                    issues.append({
                        "rule": "python/test-hygiene",
                        "file": rel,
                        "line": node.lineno,
                        "message": "pytest-mock 'mocker' fixture is forbidden in tests",
                    })
                if "snapshot" in arg_names:
                    issues.append({
                        "rule": "python/test-hygiene",
                        "file": rel,
                        "line": node.lineno,
                        "message": "snapshot fixture assertions are forbidden in tests",
                    })
                for dec in node.decorator_list:
                    dec_target = dec.func if isinstance(dec, ast.Call) else dec
                    _dmod, dfn, dfull = resolve_expr_target(dec_target, mod_aliases, sym_aliases)
                    if dfull in {"pytest.mark.skip", "pytest.mark.xfail"} or (
                        dfull == "pytest.mark.skipif"
                        and isinstance(dec, ast.Call)
                        and len(dec.args) >= 1
                        and isinstance(dec.args[0], ast.Constant)
                        and dec.args[0].value is True
                    ):
                        issues.append({
                            "rule": "python/test-hygiene",
                            "file": rel,
                            "line": dec.lineno,
                            "message": f"skipped/xfail test decorator '@{dfull}' is forbidden",
                        })
        elif isinstance(node, ast.Assert) and is_prod_src:
            issues.append({
                "rule": "python/safety",
                "file": rel,
                "line": node.lineno,
                "message": "'assert' is stripped under python -O and forbidden in src/; raise an explicit exception",
            })
        elif isinstance(node, ast.Raise) and is_prod_src:
            exc = node.exc
            if isinstance(exc, ast.Name) and exc.id == "NotImplementedError":
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "NotImplementedError stub is forbidden in src/",
                })
            elif isinstance(exc, ast.Call):
                _emod, efn, _efull = resolve_expr_target(exc.func, mod_aliases, sym_aliases)
                if efn == "NotImplementedError":
                    issues.append({
                        "rule": "python/safety",
                        "file": rel,
                        "line": node.lineno,
                        "message": "NotImplementedError stub is forbidden in src/",
                    })
            if not is_egress and secret_vars and (
                (node.exc is not None and bool(collect_names(node.exc) & secret_vars))
                or (node.cause is not None and bool(collect_names(node.cause) & secret_vars))
            ):
                issues.append({
                    "rule": "machine/egress",
                    "file": rel,
                    "line": node.lineno,
                    "message": "un-declassified Secret value must not be raised in an exception",
                })
        elif isinstance(node, ast.Constant) and isinstance(node.value, str) and is_prod_src:
            if "not yet implemented" in node.value.lower():
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "unfinished stub ('not yet implemented') is forbidden in src/",
                })
        elif isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or) and is_prod_src:
            if len(node.values) >= 2:
                is_env, _ = is_secret_env_lookup(node.values[0], mod_aliases, sym_aliases)
                if is_env and is_nonempty_str_const(node.values[1]):
                    issues.append({
                        "rule": "python/no-secret-env-default",
                        "file": rel,
                        "line": node.lineno,
                        "message": "hardcoded fallback default for secret environment variable is forbidden",
                    })
        elif isinstance(node, ast.JoinedStr) and is_prod_src and not is_egress and secret_vars:
            for val in node.values:
                if isinstance(val, ast.FormattedValue) and (collect_names(val.value) & secret_vars):
                    issues.append({
                        "rule": "machine/egress",
                        "file": rel,
                        "line": node.lineno,
                        "message": "un-declassified Secret value must not be interpolated into an f-string",
                    })
                    break
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add) and is_prod_src and not is_egress and secret_vars:
            if (collect_names(node.left) & secret_vars) or (collect_names(node.right) & secret_vars):
                other = node.right if (collect_names(node.left) & secret_vars) else node.left
                if isinstance(other, ast.Constant) and isinstance(other.value, str):
                    issues.append({
                        "rule": "machine/egress",
                        "file": rel,
                        "line": node.lineno,
                        "message": "un-declassified Secret value must not be concatenated with strings",
                    })
        elif isinstance(node, ast.Assign):
            if any(target_mutates_cap_dict(t, cap_vars) for t in node.targets):
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": "mutating __dict__ on a machine capability or secret value is forbidden outside gen/",
                })
        elif isinstance(node, ast.AugAssign):
            if target_mutates_cap_dict(node.target, cap_vars):
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": "mutating __dict__ on a machine capability or secret value is forbidden outside gen/",
                })
        elif isinstance(node, ast.Delete):
            if any(target_mutates_cap_dict(t, cap_vars) for t in node.targets):
                issues.append({
                    "rule": "machine/casts",
                    "file": rel,
                    "line": node.lineno,
                    "message": "mutating __dict__ on a machine capability or secret value is forbidden outside gen/",
                })
        elif isinstance(node, ast.ExceptHandler) and node.type is None:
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
            if is_test:
                _amod, _afn, afull = resolve_expr_target(node, mod_aliases, sym_aliases)
                if afull == "unittest.mock" and not has_allow(lines, node.lineno, "python/no-mock"):
                    issues.append({
                        "rule": "python/no-mock",
                        "file": rel,
                        "line": node.lineno,
                        "message": "unittest.mock is forbidden in tests without '# vibestack-allow: python/no-mock -- <reason>'",
                    })
        elif isinstance(node, ast.Call):
            mod, fn, full = resolve_expr_target(node.func, mod_aliases, sym_aliases)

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

            if (full == "typing.cast" or (mod == "" and fn == "cast")) and len(node.args) >= 1 and type_expr_has_capability(node.args[0]):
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

            if mod == "dataclasses" and fn == "replace":
                bad_kw = any(kw.arg in {"_Secret__value", "_proof", "_witness"} for kw in node.keywords)
                if (len(node.args) >= 1 and expr_is_capability(node.args[0], cap_vars)) or bad_kw:
                    issues.append({
                        "rule": "machine/casts",
                        "file": rel,
                        "line": node.lineno,
                        "message": "dataclasses.replace() on a machine capability or secret value is forbidden outside gen/",
                    })

            if isinstance(node.func, ast.Attribute) and node.func.attr == "__new__":
                if expr_is_capability(node.func.value, cap_vars) or (
                    full == "object.__new__" and len(node.args) >= 1 and expr_is_capability(node.args[0], cap_vars)
                ):
                    issues.append({
                        "rule": "machine/casts",
                        "file": rel,
                        "line": node.lineno,
                        "message": "bypassing capability/secret construction via __new__ is forbidden outside gen/",
                    })

            if isinstance(node.func, ast.Attribute) and node.func.attr in {"update", "setdefault", "pop", "popitem", "clear"}:
                recv = node.func.value
                is_dict_mut = (
                    (isinstance(recv, ast.Attribute) and recv.attr == "__dict__" and expr_is_capability(recv.value, cap_vars))
                    or (isinstance(recv, ast.Call) and call_name(recv.func) == "vars" and len(recv.args) >= 1 and expr_is_capability(recv.args[0], cap_vars))
                )
                if is_dict_mut:
                    issues.append({
                        "rule": "machine/casts",
                        "file": rel,
                        "line": node.lineno,
                        "message": "mutating __dict__ on a machine capability or secret value is forbidden outside gen/",
                    })

            if mod == "shelve" and fn == "open":
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "shelve.open() uses pickle internally and is forbidden",
                })

            if full in {"__import__", "builtins.__import__", "importlib.import_module"}:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "dynamic import (__import__/importlib.import_module) is forbidden",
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

            if full in {"eval", "exec", "compile", "builtins.eval", "builtins.exec", "builtins.compile"}:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"{fn}() is forbidden",
                })

            if mod == "pickle" and fn in {"load", "loads", "Unpickler"}:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"pickle.{fn} is forbidden",
                })

            if mod == "os" and fn in OS_SHELL_FUNCS:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"os.{fn}() shell execution is forbidden; use subprocess.run(..., shell=False)",
                })

            if mod == "marshal" and fn in MARSHAL_FUNCS:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "marshal.load/loads is forbidden",
                })

            if mod == "yaml" and fn in {"unsafe_load", "full_load", "unsafe_load_all", "full_load_all"}:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"yaml.{fn}() is forbidden; use yaml.safe_load()",
                })
            elif mod == "yaml" and fn in {"load", "load_all"}:
                loader_node = node.args[1] if len(node.args) >= 2 else None
                if loader_node is None:
                    for kw in node.keywords:
                        if kw.arg == "Loader":
                            loader_node = kw.value
                            break
                loader_tail = (dotted_name(loader_node) or "").split(".")[-1] if loader_node is not None else ""
                if loader_tail not in SAFE_YAML_LOADERS:
                    issues.append({
                        "rule": "python/safety",
                        "file": rel,
                        "line": node.lineno,
                        "message": f"yaml.{fn}() without Loader=SafeLoader is forbidden; use yaml.safe_load() or Loader=yaml.SafeLoader",
                    })

            if mod == "ctypes" and fn in CTYPES_UNSAFE_FUNCS:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"ctypes raw memory/FFI call '{full or fn}' is forbidden",
                })

            if mod == "subprocess" and fn in SUBPROCESS_ALWAYS_SHELL:
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": f"subprocess.{fn}() always invokes a shell and is forbidden",
                })
            elif full == "asyncio.create_subprocess_shell":
                issues.append({
                    "rule": "python/safety",
                    "file": rel,
                    "line": node.lineno,
                    "message": "asyncio.create_subprocess_shell() is forbidden; use create_subprocess_exec()",
                })
            elif mod == "subprocess" and fn in SUBPROCESS_FUNCS:
                for kw in node.keywords:
                    if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                        issues.append({
                            "rule": "python/safety",
                            "file": rel,
                            "line": node.lineno,
                            "message": "subprocess calls with shell=True are forbidden",
                        })

            if is_prod_src and full in {"print", "builtins.print"}:
                issues.append({
                    "rule": "python/no-print",
                    "file": rel,
                    "line": node.lineno,
                    "message": "print() is forbidden in src/; use structured logging or sys.stdout.write()",
                })

            if is_prod_src:
                if full == "time.sleep":
                    issues.append({
                        "rule": "python/no-timers",
                        "file": rel,
                        "line": node.lineno,
                        "message": "time.sleep() is forbidden in src/",
                    })
                elif full == "asyncio.sleep":
                    first = node.args[0] if node.args else None
                    if first is None or not is_literal_zero(first):
                        issues.append({
                            "rule": "python/no-timers",
                            "file": rel,
                            "line": node.lineno,
                            "message": "non-zero asyncio.sleep() is forbidden in src/ (only literal asyncio.sleep(0) yield is allowed)",
                        })
                elif full in {"threading.Timer", "sched.scheduler"}:
                    issues.append({
                        "rule": "python/no-timers",
                        "file": rel,
                        "line": node.lineno,
                        "message": f"{full}() timer is forbidden in src/",
                    })

                is_env, has_default = is_secret_env_lookup(node, mod_aliases, sym_aliases)
                if is_env and has_default:
                    issues.append({
                        "rule": "python/no-secret-env-default",
                        "file": rel,
                        "line": node.lineno,
                        "message": "hardcoded fallback default for secret environment variable is forbidden",
                    })

                if fn in SQL_EXEC_METHODS and isinstance(node.func, ast.Attribute):
                    sql_arg = node.args[0] if node.args else None
                    if sql_arg is None:
                        for kw in node.keywords:
                            if kw.arg in {"sql", "query", "statement"}:
                                sql_arg = kw.value
                                break
                    if expr_is_dynamic_sql(sql_arg, dynamic_sql_vars):
                        issues.append({
                            "rule": "python/no-sql-injection",
                            "file": rel,
                            "line": node.lineno,
                            "message": f"dynamic string formatting in .{fn}() is forbidden; use parameterized queries",
                        })

                if not is_egress and secret_vars:
                    is_secret_sink = (
                        full in {"print", "builtins.print", "str", "builtins.str", "repr", "builtins.repr", "json.dumps"}
                        or (fn in LOG_METHODS and (mod == "logging" or "log" in full.lower()))
                    )
                    if is_secret_sink:
                        all_args = list(node.args) + [kw.value for kw in node.keywords]
                        if any(collect_names(arg) & secret_vars for arg in all_args):
                            issues.append({
                                "rule": "machine/egress",
                                "file": rel,
                                "line": node.lineno,
                                "message": f"un-declassified Secret value must not be passed to {full or fn}",
                            })

            if is_test:
                if full == "pytest.skip":
                    issues.append({
                        "rule": "python/test-hygiene",
                        "file": rel,
                        "line": node.lineno,
                        "message": "pytest.skip() is forbidden in tests",
                    })
                if fn == "assert_match_snapshot":
                    issues.append({
                        "rule": "python/test-hygiene",
                        "file": rel,
                        "line": node.lineno,
                        "message": "snapshot assertions are forbidden in tests",
                    })
                if isinstance(node.func, ast.Attribute) and fn in {"setattr", "delattr"}:
                    recv = dotted_name(node.func.value) or ""
                    if recv == "monkeypatch" and len(node.args) >= 1:
                        target0 = node.args[0]
                        is_own = (
                            (isinstance(target0, ast.Constant) and isinstance(target0.value, str) and target0.value.split(".")[0] in local_pkgs)
                            or (isinstance(target0, ast.Name) and target0.id in local_mod_bindings)
                        )
                        if is_own:
                            issues.append({
                                "rule": "python/test-hygiene",
                                "file": rel,
                                "line": node.lineno,
                                "message": "monkeypatch on project-owned code is forbidden; fake only external boundaries",
                            })
                if (full in {"unittest.mock.patch", "unittest.mock.patch.object"} or (mod == "unittest.mock" and fn == "patch")) and len(node.args) >= 1:
                    target0 = node.args[0]
                    is_own_patch = (
                        (isinstance(target0, ast.Constant) and isinstance(target0.value, str) and target0.value.split(".")[0] in local_pkgs)
                        or (isinstance(target0, ast.Name) and target0.id in local_mod_bindings)
                    )
                    if is_own_patch:
                        issues.append({
                            "rule": "python/no-mock",
                            "file": rel,
                            "line": node.lineno,
                            "message": "mocking project-owned modules with unittest.mock.patch is forbidden",
                        })

    check_requests_scope(tree.body, rel, issues, mod_aliases, sym_aliases)
    if is_egress:
        check_egress_scope(tree.body, rel, issues, mod_aliases, sym_aliases)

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
own_machines = set(payload.get("ownMachines", []))
local_pkgs = set(payload.get("localPkgs", []))
all_issues = []
for rel in files:
    all_issues.extend(check_file(owner_dir, rel, own_machines, local_pkgs))
all_issues.sort(key=lambda item: (item["file"], item["line"], item["rule"], item["message"]))
sys.stdout.write(json.dumps(all_issues))
`;

function resolveVenvPython(ownerDir: string): string | undefined {
  const binDir = process.platform === "win32" ? "Scripts" : "bin";
  const ext = process.platform === "win32" ? ".exe" : "";
  for (const name of ["python3", "python"]) {
    const candidate = path.join(ownerDir, ".venv", binDir, `${name}${ext}`);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function collectPythonOwnerContext(ownerDir: string): { ownMachines: string[]; localPkgs: string[] } {
  const ownMachines: string[] = [];
  const genDir = path.join(ownerDir, "gen");
  if (fs.existsSync(genDir)) {
    try {
      for (const item of fs.readdirSync(genDir)) {
        if (item.endsWith("_machine.py")) ownMachines.push(item.slice(0, -3));
      }
    } catch { /* ignore */ }
  }
  const localPkgs = new Set<string>(["gen", "src"]);
  for (const base of [ownerDir, path.join(ownerDir, "src")]) {
    if (!fs.existsSync(base)) continue;
    try {
      for (const item of fs.readdirSync(base, { withFileTypes: true })) {
        if (item.isDirectory() && !SKIP_DIRS.has(item.name) && !item.name.startsWith(".")) {
          localPkgs.add(item.name);
        }
      }
    } catch { /* ignore */ }
  }
  return { ownMachines, localPkgs: [...localPkgs] };
}

async function lintPythonOwner(ownerDir: string): Promise<PolyglotLintResult> {
  const files = walkFiles(ownerDir, ".py");
  if (files.length === 0) return summarize("python", []);
  const pyBin = resolveVenvPython(ownerDir) ?? onPath("python3") ?? onPath("python");
  if (!pyBin) {
    return summarize("python", [{
      rule: "python/runtime",
      file: ".",
      line: 1,
      message: "python3 is not on PATH; cannot run Python AST policy linter",
    }]);
  }
  const { ownMachines, localPkgs } = collectPythonOwnerContext(ownerDir);
  const output = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(pyBin, ["-S", "-c", PYTHON_AST_CHECKER], {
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
    child.stdin.end(JSON.stringify({ ownerDir, files, ownMachines, localPkgs }));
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
const RUST_BIN_FILE_RE = /(?:^|\/)src\/(?:main\.rs|bin\/)/;
const RUST_TEST_FILE_RE = /(?:^|\/)tests\/|_test\.rs$/;
const RUST_AUTH_FILE_RE = /(?:^|\/)(?:auth|[^/]+[._]auth)\.rs$/;
const RUST_EGRESS_FILE_RE = /(?:^|\/)(?:egress|[^/]+[._]egress)\.rs$/;
const RUST_DECLASSIFY_RE = /^declassify(?:_to)?_[A-Za-z0-9_]+$/;
const RUST_FORBIDDEN_EGRESS_MACROS = new Set([
  "println", "eprintln", "print", "eprint", "format", "format_args", "dbg", "write", "writeln", "panic", "anyhow", "bail",
]);
const RUST_TRACING_MACROS = new Set(["trace", "debug", "info", "warn", "error", "event", "span"]);
const RUST_REQ_EXTRACTORS = new Set(["Json", "Query", "Path", "HeaderMap"]);
const RUST_REQ_IDENTS = new Set(["headers", "req", "request", "body", "payload", "query", "params"]);
const RUST_ALLOW_REASON_RE = /--\s*\S|reason\s*:/i;
const RUST_ALLOWED_COMMENT_RE = /^(?:\/\/\/|\/\/!|\/\*\*|\/\*!|\/\/\s*(?:[A-Za-z0-9_./-]+\.md\b|spec\/|--\s*\S|reason\s*:|SAFETY\s*:|CHECK\s*:|@audit\b|rustfmt::|clippy::|kani::|verus::|SPDX-License-Identifier\s*:))/i;
const RUST_FORBIDDEN_ALLOW_LINTS = /\b(?:warnings|clippy::all|clippy::todo|clippy::unimplemented|clippy::dbg_macro)\b/;
const RUST_REASONED_ALLOW_LINTS = /\b(?:clippy::(?:unwrap_used|expect_used|panic|print_stdout|print_stderr|too_many_lines)|dead_code|unused|unused_variables|unused_imports)\b/;
const RUST_SQL_FUNCS = new Set(["query", "query_as", "query_scalar", "execute", "sql_query", "prepare"]);
const SOLANA_UNCHECKED_MATH = new Set([
  "wrapping_add", "wrapping_sub", "wrapping_mul", "unchecked_add", "unchecked_sub", "unchecked_mul",
]);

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

function hasLineCommentMatch(comments: ReadonlyMap<number, string[]>, line: number, re: RegExp, lookback = 1): boolean {
  for (let delta = 0; delta <= lookback; delta += 1) {
    const list = comments.get(line - delta);
    if (list?.some((c) => re.test(c))) return true;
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
  isSrc: boolean,
  isTests: boolean,
  issues: PolyglotLintIssue[],
): void {
  for (let i = 0; i + 2 < code.length; i += 1) {
    if (code[i]!.text !== "#") continue;
    const isInner = code[i + 1]!.text === "!";
    const bracketIdx = isInner ? i + 2 : i + 1;
    if (code[bracketIdx]?.text !== "[") continue;
    const bracketEnd = findBalancedEnd(code, bracketIdx, "[", "]");
    const attrName = code[bracketIdx + 1]?.text;
    const line = code[i]!.line;

    if (attrName === "ignore") {
      issues.push({
        rule: "rust/test-hygiene",
        file: rel,
        line,
        message: "#[ignore] skipped tests are forbidden",
      });
      continue;
    }
    if (attrName === "automock") {
      issues.push({
        rule: "rust/test-hygiene",
        file: rel,
        line,
        message: "mockall #[automock] is forbidden; test against real code or boundary emulators",
      });
      continue;
    }
    if (attrName !== "allow" && attrName !== "expect") continue;

    const joined = code.slice(bracketIdx + 2, bracketEnd).map((t) => t.text).join("");
    if (isSrc && /\bunsafe_code\b/.test(joined)) {
      issues.push({
        rule: "rust/unsafe",
        file: rel,
        line,
        message: `#[${attrName}(unsafe_code)] is forbidden in src/`,
      });
    }
    if (RUST_FORBIDDEN_ALLOW_LINTS.test(joined)) {
      issues.push({
        rule: "rust/hygiene",
        file: rel,
        line,
        message: `#[${attrName}(...)] on warnings/clippy::all/todo/unimplemented/dbg_macro is forbidden`,
      });
    }
    if (!isTests && RUST_REASONED_ALLOW_LINTS.test(joined)) {
      const hasAttrReason = /\breason\s*=/.test(joined);
      if (!hasAttrReason && !hasLineCommentMatch(comments, line, RUST_ALLOW_REASON_RE)) {
        issues.push({
          rule: "rust/hygiene",
          file: rel,
          line,
          message: `#[${attrName}(...)] requires a reason (reason = "..." or // -- <reason>)`,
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
  hasLogImport: boolean,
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
      const isQualifiedLog = RUST_TRACING_MACROS.has(tok.text)
        && code[i - 1]?.text === "::"
        && (code[i - 2]?.text === "tracing" || code[i - 2]?.text === "log");
      const isUnqualifiedLog = hasLogImport && RUST_TRACING_MACROS.has(tok.text) && code[i - 1]?.text !== "::";
      if ((RUST_FORBIDDEN_EGRESS_MACROS.has(tok.text) || isQualifiedLog || isUnqualifiedLog) && sliceUsesReleased(i + 3, end - 1)) {
        issues.push({
          rule: "machine/egress",
          file: rel,
          line: tok.line,
          message: `declassified secret value must not be passed to ${tok.text}!`,
        });
      }
    }

    if (tok.text === "Err" && code[i + 1]?.text === "(") {
      const end = findBalancedEnd(code, i + 1, "(", ")");
      if (sliceUsesReleased(i + 2, end - 1)) {
        issues.push({
          rule: "machine/egress",
          file: rel,
          line: tok.line,
          message: "declassified secret value must not be propagated inside Err(...)",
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

function checkRustEnvAndSqlAndTimers(
  code: readonly RustToken[],
  comments: ReadonlyMap<number, string[]>,
  rel: string,
  lang: "rust" | "solana",
  isBin: boolean,
  cfgTestRanges: readonly [number, number][],
  issues: PolyglotLintIssue[],
): void {
  const inCfgTest = (idx: number) => cfgTestRanges.some(([s, e]) => idx >= s && idx <= e);
  const dynamicSqlVars = new Set<string>();

  for (let i = 0; i < code.length; i += 1) {
    if (inCfgTest(i)) continue;
    const tok = code[i]!;

    if (tok.text === "let") {
      const binding = parseRustLetBinding(code, i, code.length);
      if (binding) {
        const semi = findRustStatementEnd(code, binding.eqIdx + 1, code.length);
        for (let k = binding.eqIdx + 1; k < semi; k += 1) {
          if (code[k]!.text === "format" && code[k + 1]?.text === "!" && code[k + 2]?.text === "(") {
            const fmtEnd = findBalancedEnd(code, k + 2, "(", ")");
            if (code.slice(k + 3, fmtEnd).some((t) => t.kind === "string" && SQL_KEYWORD_RE.test(t.text))) {
              dynamicSqlVars.add(binding.varName);
            }
          }
        }
      }
    }

    if (tok.text === "var" && code[i - 1]?.text === "::" && code[i - 2]?.text === "env" && code[i + 1]?.text === "(") {
      const argEnd = findBalancedEnd(code, i + 1, "(", ")");
      const keyTok = code[i + 2];
      if (keyTok?.kind === "string" && SECRET_ENV_KEY_RE.test(keyTok.text)) {
        const semi = findRustStatementEnd(code, argEnd + 1, code.length);
        for (let k = argEnd + 1; k < semi; k += 1) {
          if (code[k]!.text === "." && (code[k + 1]?.text === "unwrap_or" || code[k + 1]?.text === "unwrap_or_else") && code[k + 2]?.text === "(") {
            const fbEnd = findBalancedEnd(code, k + 2, "(", ")");
            const hasNonEmptyLit = code.slice(k + 3, fbEnd).some((t) => t.kind === "string" && t.text.length > 2);
            if (hasNonEmptyLit) {
              issues.push({
                rule: "rust/secrets",
                file: rel,
                line: tok.line,
                message: "hardcoded fallback default for secret environment variable is forbidden",
              });
            }
            break;
          }
        }
      }
    }

    if (RUST_SQL_FUNCS.has(tok.text) && code[i + 1]?.text === "(") {
      const end = findBalancedEnd(code, i + 1, "(", ")");
      const argSlice = code.slice(i + 2, end);
      const hasFormatSql = argSlice.some((t, idx) =>
        t.text === "format"
        && argSlice[idx + 1]?.text === "!"
        && argSlice.slice(idx + 2).some((s) => s.kind === "string" && SQL_KEYWORD_RE.test(s.text)),
      );
      const hasDynamicVar = argSlice.some((t) => t.kind === "ident" && dynamicSqlVars.has(t.text));
      if (hasFormatSql || hasDynamicVar) {
        issues.push({
          rule: "rust/sql-injection",
          file: rel,
          line: tok.line,
          message: `dynamic format!() SQL in ${tok.text}() is forbidden; use bound parameters`,
        });
      }
    }

    if (!isBin && tok.text === "sleep" && code[i + 1]?.text === "(" && code[i - 1]?.text === "::") {
      const prev2 = code[i - 2]?.text;
      if (prev2 === "thread") {
        issues.push({
          rule: "rust/no-timers",
          file: rel,
          line: tok.line,
          message: "std::thread::sleep() is forbidden in src/",
        });
      } else if (prev2 === "time" && code[i - 3]?.text === "::" && code[i - 4]?.text === "tokio") {
        const end = findBalancedEnd(code, i + 1, "(", ")");
        const argsText = code.slice(i + 2, end).map((t) => t.text).join("");
        const isZero = /ZERO|from_(?:millis|secs|micros|nanos)\(0\)/.test(argsText);
        if (!isZero) {
          issues.push({
            rule: "rust/no-timers",
            file: rel,
            line: tok.line,
            message: "tokio::time::sleep() timer is forbidden in src/",
          });
        }
      }
    }

    if (lang === "solana") {
      if ((tok.text === "AccountInfo" || tok.text === "UncheckedAccount") && code[i - 1]?.text === ":") {
        if (!hasLineCommentMatch(comments, tok.line, /\/\/\/\s*CHECK\s*:/, 3)) {
          issues.push({
            rule: "solana/account-check",
            file: rel,
            line: tok.line,
            message: `${tok.text} field requires a '/// CHECK: <reason>' doc comment`,
          });
        }
      }
      if (SOLANA_UNCHECKED_MATH.has(tok.text) && code[i - 1]?.text === "." && code[i + 1]?.text === "(") {
        if (!hasLineCommentMatch(comments, tok.line, /--\s*\S|@audit\b/)) {
          issues.push({
            rule: "solana/unchecked-math",
            file: rel,
            line: tok.line,
            message: `${tok.text}() requires checked/saturating arithmetic or an explicit '// -- <reason>' / '// @audit' comment`,
          });
        }
      }
    }
  }
}

function findRustCfgTestRanges(code: readonly RustToken[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (let i = 0; i + 5 < code.length; i += 1) {
    if (code[i]!.text === "#" && code[i + 1]?.text === "[" && code[i + 2]?.text === "cfg" && code[i + 3]?.text === "(") {
      const attrEnd = findBalancedEnd(code, i + 1, "[", "]");
      const joined = code.slice(i + 4, attrEnd).map((t) => t.text).join("");
      if (!/\btest\b/.test(joined)) continue;
      for (let k = attrEnd + 1; k < code.length; k += 1) {
        if (code[k]!.text === "{") {
          const end = findBalancedEnd(code, k, "{", "}");
          ranges.push([k, end]);
          i = end;
          break;
        }
        if (code[k]!.text === ";") break;
      }
    }
  }
  return ranges;
}

function isGeneratedRustCrate(name: string): boolean {
  return name.endsWith("_gen") || name.endsWith("_machine");
}

function lintRustFile(
  rel: string,
  source: string,
  lang: "rust" | "solana",
  ownCrates: ReadonlySet<string>,
  issues: PolyglotLintIssue[],
): void {
  const allTokens = tokenizeRust(source);
  const comments = commentLinesByLine(allTokens);
  const code = allTokens.filter((t) => t.kind !== "comment");
  const isSrc = RUST_SRC_FILE_RE.test(rel);
  const isBin = RUST_BIN_FILE_RE.test(rel);
  const isTests = RUST_TEST_FILE_RE.test(rel);
  const isCrateRoot = RUST_CRATE_ROOT_RE.test(rel);
  const isAuth = RUST_AUTH_FILE_RE.test(rel);
  const isEgress = RUST_EGRESS_FILE_RE.test(rel);
  const cfgTestRanges = findRustCfgTestRanges(code);
  const inCfgTest = (idx: number) => cfgTestRanges.some(([s, e]) => idx >= s && idx <= e);

  if (isCrateRoot && !hasForbidUnsafeCode(code)) {
    issues.push({
      rule: "rust/unsafe",
      file: rel,
      line: 1,
      message: "crate root must declare #![forbid(unsafe_code)]",
    });
  }

  for (const tok of allTokens) {
    if (tok.kind !== "comment") continue;
    if (WARN_COMMENT_RE.test(tok.text)) {
      issues.push({
        rule: "rust/hygiene",
        file: rel,
        line: tok.line,
        message: "TODO/FIXME/LEGACY/DEPRECATED comments are forbidden",
      });
    } else if (!RUST_ALLOWED_COMMENT_RE.test(tok.text)) {
      issues.push({
        rule: "rust/comments",
        file: rel,
        line: tok.line,
        message: "stray comment is forbidden; only spec citations, doc comments, and governed directives are allowed",
      });
    }
  }

  checkRustAttributes(code, comments, rel, isSrc, isTests, issues);

  const localModules = new Set<string>();
  let hasLogImport = false;
  for (let i = 0; i + 1 < code.length; i += 1) {
    if (code[i]!.text === "mod" && code[i + 1]?.kind === "ident") {
      localModules.add(code[i + 1]!.text);
    }
    if (code[i]!.text === "use" && code[i + 1]?.kind === "ident") {
      const rootIdent = code[i + 1]!.text;
      if (rootIdent === "tracing" || rootIdent === "log") hasLogImport = true;
      if (rootIdent === "mockall" || rootIdent === "insta") {
        issues.push({
          rule: "rust/test-hygiene",
          file: rel,
          line: code[i]!.line,
          message: `'${rootIdent}' mocking/snapshot crate is forbidden; test against real code or boundary emulators`,
        });
      }
      if (rootIdent === "crate" || rootIdent === "self" || rootIdent === "super" || ownCrates.has(rootIdent)) {
        for (let k = i + 2; k < code.length && code[k]!.text !== ";"; k += 1) {
          if (code[k]!.kind === "ident" && isGeneratedRustCrate(code[k]!.text)) localModules.add(code[k]!.text);
        }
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

    if (
      (tok.text === "mock" || tok.text === "assert_snapshot" || tok.text === "assert_debug_snapshot" || tok.text === "assert_json_snapshot")
      && code[i + 1]?.text === "!"
    ) {
      issues.push({
        rule: "rust/test-hygiene",
        file: rel,
        line: tok.line,
        message: `${tok.text}!() mocking/snapshot macro is forbidden`,
      });
    }

    if (!isTests && !isAuth && !inCfgTest(i) && tok.text === "authenticated" && code[i + 1]?.text === "(") {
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
      if (crateTok?.kind === "ident" && isGeneratedRustCrate(crateTok.text) && !ownCrates.has(crateTok.text)) {
        issues.push({
          rule: "machine/own",
          file: rel,
          line: crateTok.line,
          message: `cannot import another owner's machine crate '${crateTok.text}'`,
        });
      }
    } else if (
      tok.kind === "ident"
      && isGeneratedRustCrate(tok.text)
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

    if (tok.text === "fn" && code[i + 1]?.kind === "ident") {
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
        if (isEgress) {
          checkRustEgressFnBody(code, braceIdx, bodyEnd, isPubFn, hasLogImport, rel, issues);
        }
        if (isSrc && !inCfgTest(i)) {
          const codeLineSet = new Set<number>();
          for (let k = i; k <= bodyEnd; k += 1) codeLineSet.add(code[k]!.line);
          if (codeLineSet.size > MAX_FUNCTION_LINES) {
            issues.push({
              rule: "rust/max-lines",
              file: rel,
              line: tok.line,
              message: `function '${code[i + 1]!.text}' exceeds ${MAX_FUNCTION_LINES} lines (too_many_lines)`,
            });
          }
        }
      }
    }
  }

  if (isSrc) {
    checkRustEnvAndSqlAndTimers(code, comments, rel, lang, isBin, cfgTestRanges, issues);
  }
  checkRustRequests(code, rel, issues);
}

function collectRustWorkspaceCrates(ownerDir: string): { ownCrates: Set<string>; manifests: string[] } {
  const ownCrates = new Set<string>();
  const manifests: string[] = [];
  const tryAddManifest = (relPath: string) => {
    const abs = path.join(ownerDir, relPath);
    if (!fs.existsSync(abs)) return;
    manifests.push(relPath);
    const pkg = readCargoPackageName(abs);
    if (pkg) ownCrates.add(pkg);
  };
  tryAddManifest("Cargo.toml");
  tryAddManifest("gen/Cargo.toml");

  for (const memberRel of discoverCargoWorkspaceMembers(ownerDir)) {
    tryAddManifest(memberRel === "." ? "Cargo.toml" : `${memberRel}/Cargo.toml`);
  }
  const genRoot = path.resolve(ownerDir, "gen");
  for (const relManifest of [...new Set(manifests)]) {
    if (relManifest.startsWith("gen/") || relManifest === "gen/Cargo.toml") continue;
    const absManifest = path.join(ownerDir, relManifest);
    const manifestDir = path.dirname(absManifest);
    try {
      const text = fs.readFileSync(absManifest, "utf8");
      for (const m of text.matchAll(/^([A-Za-z0-9_-]+)\s*=\s*\{[^}\n]*\bpath\s*=\s*"([^"]+)"/gm)) {
        const depCrate = m[1]!.replaceAll("-", "_");
        const depTarget = path.resolve(manifestDir, m[2]!);
        if (depTarget === genRoot) ownCrates.add(depCrate);
      }
    } catch { /* ignore */ }
  }
  return { ownCrates, manifests: [...new Set(manifests)] };
}

export function cargoSectionName(section: string): string {
  return section.replace(/[\u200b-\u200d\ufeff]/g, "").trim();
}

function checkCargoTomlLints(ownerDir: string, manifests: readonly string[], issues: PolyglotLintIssue[]): void {
  const forbiddenClippy = new Set(["unwrap_used", "expect_used", "panic", "todo", "unimplemented", "dbg_macro", "all"]);
  for (const rel of manifests) {
    if (rel.startsWith("gen/") || rel === "gen/Cargo.toml") continue;
    let text: string;
    try { text = fs.readFileSync(path.join(ownerDir, rel), "utf8"); } catch { continue; }
    const lines = text.split(/\r?\n/);
    let section = "";
    for (let idx = 0; idx < lines.length; idx += 1) {
      const clean = lines[idx]!.replace(/#.*$/, "").trim();
      if (!clean) continue;
      const hdr = /^\[([^\]]+)\]$/.exec(clean);
      if (hdr) { section = cargoSectionName(hdr[1]!); continue; }
      const isRustLints = section === "lints.rust" || section === "workspace.lints.rust";
      const isClippyLints = section === "lints.clippy" || section === "workspace.lints.clippy";
      if (!isRustLints && !isClippyLints) continue;
      const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(clean);
      if (!kv) continue;
      const key = kv[1]!;
      const level = (/\blevel\s*=\s*["']?([a-z]+)["']?/i.exec(kv[2]!)?.[1] ?? kv[2]!.replace(/^["']|["']$/g, "")).toLowerCase();
      if (isRustLints && key === "unsafe_code" && (level === "allow" || level === "warn")) {
        issues.push({
          rule: "rust/unsafe",
          file: rel,
          line: idx + 1,
          message: `[${section}] unsafe_code = "${level}" is forbidden`,
        });
      }
      if (isClippyLints && forbiddenClippy.has(key) && (level === "allow" || level === "warn")) {
        issues.push({
          rule: "rust/hygiene",
          file: rel,
          line: idx + 1,
          message: `[${section}] ${key} = "${level}" weakens required strict Clippy checks`,
        });
      }
    }
  }
}

export function auditCargoTomlLints(ownerDir: string): PolyglotLintIssue[] {
  const { manifests } = collectRustWorkspaceCrates(ownerDir);
  const issues: PolyglotLintIssue[] = [];
  checkCargoTomlLints(ownerDir, manifests, issues);
  sortIssues(issues);
  return issues;
}

function lintRustOwner(ownerDir: string, lang: "rust" | "solana"): PolyglotLintResult {
  const files = walkFiles(ownerDir, ".rs");
  if (files.length === 0) return summarize(lang, []);
  const { ownCrates, manifests } = collectRustWorkspaceCrates(ownerDir);
  const issues: PolyglotLintIssue[] = [];
  checkCargoTomlLints(ownerDir, manifests, issues);
  for (const rel of files) {
    const source = fs.readFileSync(path.join(ownerDir, rel), "utf8");
    lintRustFile(rel, source, lang, ownCrates, issues);
  }
  sortIssues(issues);
  return summarize(lang, issues);
}

interface CStyleTokenized {
  readonly codeLines: string[];
  readonly commentLines: Map<number, string[]>;
  readonly rawLines: string[];
}

function tokenizeCStyle(source: string): CStyleTokenized {
  const rawLines = source.split(/\r?\n/);
  const codeLines: string[] = [];
  const commentLines = new Map<number, string[]>();
  const addComment = (lineNo: number, text: string) => {
    const list = commentLines.get(lineNo) ?? [];
    list.push(text);
    commentLines.set(lineNo, list);
  };
  let inBlock = false;
  let inTriple = false;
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
      if (inTriple) {
        if (ch === '"' && next === '"' && raw[i + 2] === '"') {
          inTriple = false;
          i += 2;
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
      if (ch === '"' && next === '"' && raw[i + 2] === '"') {
        inTriple = true;
        i += 2;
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
  return { codeLines, commentLines, rawLines };
}

function checkCStyleFunctionLengths(
  codeLines: readonly string[],
  fnHeaderRe: RegExp,
  rule: string,
  rel: string,
  issues: PolyglotLintIssue[],
): void {
  for (let i = 0; i < codeLines.length; i += 1) {
    const m = fnHeaderRe.exec(codeLines[i]!);
    if (!m) continue;
    const fnName = m[1] ?? "anonymous";
    let depth = 0;
    let opened = false;
    let nonEmpty = 0;
    for (let j = i; j < codeLines.length; j += 1) {
      const line = codeLines[j]!;
      if (line.trim().length > 0) nonEmpty += 1;
      for (const ch of line) {
        if (ch === "{") { depth += 1; opened = true; }
        else if (ch === "}") depth -= 1;
      }
      if (opened && depth <= 0) {
        if (nonEmpty > MAX_FUNCTION_LINES) {
          issues.push({
            rule,
            file: rel,
            line: i + 1,
            message: `function '${fnName}' exceeds ${MAX_FUNCTION_LINES} lines`,
          });
        }
        break;
      }
      if (!opened && line.includes(";")) break;
    }
  }
}

interface CStyleCommentRules {
  readonly warnRule: string;
  readonly commentRule: string;
  readonly disableRule: string;
  readonly allowedRe: RegExp;
  readonly disableRe: RegExp;
  readonly forbiddenDisableRe: RegExp;
  readonly strayMessage: string;
  readonly allowParenSingleRule?: boolean;
}

function checkCStyleComments(
  commentLines: ReadonlyMap<number, string[]>,
  rel: string,
  cfg: CStyleCommentRules,
  issues: PolyglotLintIssue[],
): void {
  for (const [lineNo, list] of commentLines) {
    for (const c of list) {
      if (WARN_COMMENT_RE.test(c)) {
        issues.push({ rule: cfg.warnRule, file: rel, line: lineNo, message: "TODO/FIXME/LEGACY/DEPRECATED comments are forbidden" });
        continue;
      }
      const dm = cfg.disableRe.exec(c);
      if (dm) {
        const directive = dm[1]!;
        const rest = (dm[2] ?? "").trim();
        const beforeReason = rest.split("--", 1)[0]!.trim();
        const isNativeParenRule = Boolean(cfg.allowParenSingleRule && /^\([A-Za-z0-9_-]+\)$/.test(rest));
        if (!/[A-Za-z0-9_-]+/.test(beforeReason)) {
          issues.push({ rule: cfg.disableRule, file: rel, line: lineNo, message: `bare '${directive}' without specific rule ID and '-- <reason>' is forbidden` });
        } else if (cfg.forbiddenDisableRe.test(beforeReason)) {
          issues.push({ rule: cfg.disableRule, file: rel, line: lineNo, message: `disabling safety/security rule in '${directive}' is forbidden` });
        } else if (!isNativeParenRule && !REASON_SUFFIX_RE.test(rest)) {
          issues.push({ rule: cfg.disableRule, file: rel, line: lineNo, message: `'${directive}' requires an explicit '-- <reason>'` });
        }
        continue;
      }
      if (!cfg.allowedRe.test(c)) {
        issues.push({ rule: cfg.commentRule, file: rel, line: lineNo, message: cfg.strayMessage });
      }
    }
  }
}

function collectTypedSecretVars(codeLines: readonly string[], declRe: RegExp): Set<string> {
  const secretVars = new Set<string>();
  for (const line of codeLines) {
    const m = declRe.exec(line);
    if (m) secretVars.add(m[1]!);
    const p = /\b([A-Za-z_]\w*)\s*:\s*Secret\w*/.exec(line);
    if (p) secretVars.add(p[1]!);
  }
  return secretVars;
}

function checkSecretLogLine(
  secretVars: ReadonlySet<string>,
  line: string,
  raw: string,
  logRe: RegExp,
  rule: string,
  rel: string,
  lineNo: number,
  issues: PolyglotLintIssue[],
): void {
  if (secretVars.size === 0 || !logRe.test(line)) return;
  for (const v of secretVars) {
    if (new RegExp(`\\b${v}\\b`).test(raw)) {
      issues.push({ rule, file: rel, line: lineNo, message: `secret value '${v}' must not be logged or printed` });
      return;
    }
  }
}

function lintSimpleOwner(
  ownerDir: string,
  lang: TargetLang,
  ext: string,
  lintFile: (rel: string, source: string, issues: PolyglotLintIssue[]) => void,
): PolyglotLintResult {
  const files = walkFiles(ownerDir, ext);
  if (files.length === 0) return summarize(lang, []);
  const issues: PolyglotLintIssue[] = [];
  for (const rel of files) {
    lintFile(rel, fs.readFileSync(path.join(ownerDir, rel), "utf8"), issues);
  }
  sortIssues(issues);
  return summarize(lang, issues);
}

const SOL_COMMENT_RULES: CStyleCommentRules = {
  warnRule: "solidity/hygiene",
  commentRule: "solidity/comments",
  disableRule: "solidity/disable-directives",
  allowedRe: /^(?:\/\/\/|\/\*\*|\s*\*|\/\/\s*(?:SPDX-License-Identifier\s*:|[A-Za-z0-9_./-]+\.md\b|spec\/|@audit\b|--\s*\S))/i,
  disableRe: /\b(forge-lint\s*:\s*disable[^\s(]*|slither-disable[^\s]*)\b(.*)$/i,
  forbiddenDisableRe: /\b(?:reentrancy-eth|arbitrary-send-eth|suicidal|controlled-delegatecall|tx-origin|unchecked-lowlevel)\b/i,
  strayMessage: "stray comment is forbidden; only SPDX, NatSpec, spec citations, @audit, and governed directives are allowed",
  allowParenSingleRule: true,
};
const SOL_PRIVKEY_ASSIGN_RE = /\b(?:key|priv|private_?key|secret|signer)\w*\s*=\s*0x[0-9a-fA-F]{64}\b/i;
const SOL_VM_PRIVKEY_RE = /\bvm\.(?:startBroadcast|addr)\s*\(\s*0x[0-9a-fA-F]{64}\b/;

function lintSolidityFile(rel: string, source: string, issues: PolyglotLintIssue[]): void {
  const { codeLines, commentLines, rawLines } = tokenizeCStyle(source);
  const isSrc = rel.startsWith("src/");
  const isScript = rel.startsWith("script/");
  checkCStyleComments(commentLines, rel, SOL_COMMENT_RULES, issues);

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const line = codeLines[i]!;
    const raw = rawLines[i]!;

    if ((isSrc || isScript) && (SOL_PRIVKEY_ASSIGN_RE.test(raw) || SOL_VM_PRIVKEY_RE.test(raw))) {
      issues.push({
        rule: "solidity/hardcoded-private-key",
        file: rel,
        line: lineNo,
        message: "hardcoded 32-byte private key literal is forbidden; read keys from vm.envUint()",
      });
    }

    if (!isSrc) continue;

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
    if (/\.\s*delegatecall\s*\(/.test(line) && !hasLineCommentMatch(commentLines, lineNo, /@audit\b/)) {
      issues.push({
        rule: "solidity/delegatecall",
        file: rel,
        line: lineNo,
        message: "delegatecall requires an explicit @audit annotation comment",
      });
    }
    if (/\bassembly\s*(?:"[^"]*"\s*)?\{/.test(line) && !hasLineCommentMatch(commentLines, lineNo, /@audit\b/)) {
      issues.push({
        rule: "solidity/assembly",
        file: rel,
        line: lineNo,
        message: "inline assembly requires an explicit @audit annotation comment",
      });
    }
    if (/\bunchecked\s*\{/.test(line) && !hasLineCommentMatch(commentLines, lineNo, /@audit\b/)) {
      issues.push({
        rule: "solidity/unchecked",
        file: rel,
        line: lineNo,
        message: "unchecked arithmetic block requires an explicit @audit annotation comment",
      });
    }
    if (/\.\s*(?:call|send)\s*(?:\{[^}]*\}\s*)?\(/.test(line)) {
      const checked = /\(\s*bool\b[^=]*=|\bbool\s+\w+\s*=|\b(?:require|if|assert)\s*\(/.test(line);
      if (!checked) {
        issues.push({
          rule: "solidity/unchecked-call",
          file: rel,
          line: lineNo,
          message: "low-level .call()/.send() must capture and check its boolean return value",
        });
      }
    }
  }

  if (isSrc) {
    checkCStyleFunctionLengths(codeLines, /\bfunction\s+([A-Za-z_]\w*)\s*\(/, "solidity/max-lines", rel, issues);
  }
}

function lintSolidityOwner(ownerDir: string): PolyglotLintResult {
  const files: string[] = [];
  for (const dirName of ["src", "script", "test"]) {
    const sub = path.join(ownerDir, dirName);
    if (fs.existsSync(sub)) {
      walkFiles(sub, ".sol", dirName, files, SOLIDITY_SKIP_DIRS);
    }
  }
  if (files.length === 0) return summarize("solidity", []);
  const issues: PolyglotLintIssue[] = [];
  for (const rel of files) {
    const source = fs.readFileSync(path.join(ownerDir, rel), "utf8");
    lintSolidityFile(rel, source, issues);
  }
  sortIssues(issues);
  return summarize("solidity", issues);
}

const SWIFT_TEST_FILE_RE = /(?:^|\/)Tests\/|Tests?\.swift$/;
const SWIFT_COMMENT_RULES: CStyleCommentRules = {
  warnRule: "swift/comments",
  commentRule: "swift/comments",
  disableRule: "swift/disable-directives",
  allowedRe: /^(?:\/\/\/|\/\*\*|\s*\*|\/\/\s*(?:[A-Za-z0-9_./-]+\.md\b|spec\/|--\s*\S|MARK\s*:|swift-tools-version\s*:|@audit\b))/i,
  disableRe: /\b(swiftlint:disable(?::(?:next|this|previous))?)\b(.*)$/i,
  forbiddenDisableRe: /\b(?:all|force_unwrapping|force_try|force_cast)\b/i,
  strayMessage: "stray comment is forbidden; only spec citations, doc comments, and governed directives are allowed",
};

function lintSwiftFile(rel: string, source: string, issues: PolyglotLintIssue[]): void {
  const { codeLines, commentLines, rawLines } = tokenizeCStyle(source);
  const isTest = SWIFT_TEST_FILE_RE.test(rel);
  checkCStyleComments(commentLines, rel, SWIFT_COMMENT_RULES, issues);
  const secretVars = collectTypedSecretVars(codeLines, /\b(?:let|var)\s+([A-Za-z_]\w*)\s*:\s*Secret\w*/);

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const line = codeLines[i]!;
    const raw = rawLines[i]!;

    if (isTest) {
      if (/\bXCTSkip\s*\(/.test(line)) {
        issues.push({ rule: "swift/test-hygiene", file: rel, line: lineNo, message: "XCTSkip() skipped tests are forbidden" });
      }
      continue;
    }

    if (/\b(?:try|as)!(?!\s*=)/.test(line) || /[A-Za-z0-9_\])]!(?!=)/.test(line)) {
      issues.push({ rule: "swift/force-unwrap", file: rel, line: lineNo, message: "force unwrap (! / try! / as!) is forbidden in Swift source" });
    }
    if (/\b(?:fatalError|preconditionFailure|exit)\s*\(/.test(line)) {
      issues.push({ rule: "swift/fatal", file: rel, line: lineNo, message: "fatalError()/preconditionFailure()/exit() is forbidden in Swift source" });
    }
    if (/\b(?:Unsafe(?:Mutable)?(?:Raw)?(?:Buffer)?Pointer|unsafeBitCast)\b/.test(line)) {
      issues.push({ rule: "swift/unsafe", file: rel, line: lineNo, message: "unsafe pointer/bitcast API is forbidden in Swift source" });
    }
    if (/\b(?:sleep|usleep|Thread\.sleep|Timer\.scheduledTimer)\s*\(/.test(line)) {
      issues.push({ rule: "swift/no-timers", file: rel, line: lineNo, message: "blocking sleep/timer call is forbidden in Swift source" });
    } else if (/\bTask\.sleep\s*\(([^)]*)\)/.test(line)) {
      const arg = /\bTask\.sleep\s*\(([^)]*)\)/.exec(line)?.[1] ?? "";
      if (!/^(?:nanoseconds:\s*)?0$/.test(arg.trim())) {
        issues.push({ rule: "swift/no-timers", file: rel, line: lineNo, message: "non-zero Task.sleep() is forbidden in Swift source" });
      }
    }
    if (/(?<![A-Za-z0-9_.])\b(?:print|debugPrint|dump)\s*\(/.test(line)) {
      issues.push({ rule: "swift/no-print", file: rel, line: lineNo, message: "print()/debugPrint()/dump() is forbidden in Swift source" });
    }
    if (/environment\s*\[\s*"[^"]*(?:SECRET|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|API_KEY|TOKEN|AUTH)[^"]*"\s*\]\s*\?\?\s*"[^"]+"/i.test(raw)) {
      issues.push({ rule: "swift/secrets", file: rel, line: lineNo, message: "hardcoded fallback default for secret environment variable is forbidden" });
    }
    if (/\b(?:execute|query|rawQuery)\s*\([^)]*"[^"]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"]*\\\(/i.test(raw)) {
      issues.push({ rule: "swift/sql-injection", file: rel, line: lineNo, message: "SQL string interpolation is forbidden; use bound parameters" });
    }
    checkSecretLogLine(secretVars, line, raw, /\b(?:print|debugPrint|NSLog|os_log|logger\.\w+)\s*\(/, "swift/secret-log", rel, lineNo, issues);
  }

  if (!isTest) {
    checkCStyleFunctionLengths(codeLines, /\bfunc\s+([A-Za-z_]\w*)\s*[<(]/, "swift/max-lines", rel, issues);
  }
}

const KOTLIN_TEST_FILE_RE = /(?:^|\/)(?:test|tests|androidTest)\/|Tests?\.kt$/;
const KOTLIN_FORBIDDEN_SUPPRESS_RE = /\b(?:ALL|UNCHECKED_CAST|UnsafeCallOnNullableType|DEPRECATION)\b/i;
const KOTLIN_COMMENT_RULES: CStyleCommentRules = {
  warnRule: "kotlin/comments",
  commentRule: "kotlin/comments",
  disableRule: "kotlin/disable-directives",
  allowedRe: /^(?:\/\*\*|\s*\*|\/\/\s*(?:[A-Za-z0-9_./-]+\.md\b|spec\/|--\s*\S|@audit\b))/i,
  disableRe: /\b(ktlint-disable|detekt\s*:\s*disable)\b(.*)$/i,
  forbiddenDisableRe: KOTLIN_FORBIDDEN_SUPPRESS_RE,
  strayMessage: "stray comment is forbidden; only spec citations, KDoc, and governed directives are allowed",
};

function lintKotlinFile(rel: string, source: string, issues: PolyglotLintIssue[]): void {
  const { codeLines, commentLines, rawLines } = tokenizeCStyle(source);
  const isTest = KOTLIN_TEST_FILE_RE.test(rel);
  checkCStyleComments(commentLines, rel, KOTLIN_COMMENT_RULES, issues);
  const secretVars = collectTypedSecretVars(codeLines, /\b(?:val|var)\s+([A-Za-z_]\w*)\s*:\s*Secret\w*/);

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const line = codeLines[i]!;
    const raw = rawLines[i]!;

    const sup = /@Suppress\s*\(([^)]*)\)/.exec(raw);
    if (sup) {
      const arg = sup[1]!.trim();
      if (!arg) {
        issues.push({ rule: "kotlin/disable-directives", file: rel, line: lineNo, message: "empty @Suppress() is forbidden" });
      } else if (KOTLIN_FORBIDDEN_SUPPRESS_RE.test(arg)) {
        issues.push({ rule: "kotlin/disable-directives", file: rel, line: lineNo, message: "@Suppress on safety/unchecked-cast rule is forbidden" });
      } else if (!hasLineCommentMatch(commentLines, lineNo, REASON_SUFFIX_RE)) {
        issues.push({ rule: "kotlin/disable-directives", file: rel, line: lineNo, message: "@Suppress(...) requires a '// -- <reason>' comment" });
      }
    }

    if (isTest) {
      if (/@(?:Ignore|Disabled)\b/.test(line)) {
        issues.push({ rule: "kotlin/test-hygiene", file: rel, line: lineNo, message: "@Ignore/@Disabled skipped tests are forbidden" });
      }
      if (/\b(?:mockk|spyk|Mockito\.mock)\s*[<(]/.test(line)) {
        issues.push({ rule: "kotlin/test-hygiene", file: rel, line: lineNo, message: "mocking framework call is forbidden in tests; test against real code or boundary emulators" });
      }
      continue;
    }

    if (line.includes("!!")) {
      issues.push({ rule: "kotlin/force-unwrap", file: rel, line: lineNo, message: "non-null assertion (!!) is forbidden in Kotlin source" });
    }
    if (/\b(?:TODO|error|exitProcess)\s*\(|\bSystem\.exit\s*\(/.test(line)) {
      issues.push({ rule: "kotlin/fatal", file: rel, line: lineNo, message: "TODO()/error()/System.exit()/exitProcess() is forbidden in Kotlin source" });
    }
    if (/\bsun\.misc\.Unsafe\b|\bRuntime\.getRuntime\s*\(\s*\)\s*\.exec\s*\(/.test(line) || (/\bProcessBuilder\s*\(/.test(line) && /"(?:sh|bash|cmd)"/.test(raw))) {
      issues.push({ rule: "kotlin/unsafe", file: rel, line: lineNo, message: "unsafe/shell execution API is forbidden in Kotlin source" });
    }
    if (/\bThread\.sleep\s*\(|\bTimer\s*\(\s*\)\s*\.schedule\s*\(/.test(line)) {
      issues.push({ rule: "kotlin/no-timers", file: rel, line: lineNo, message: "blocking sleep/timer call is forbidden in Kotlin source" });
    } else if (/\bdelay\s*\(([^)]*)\)/.test(line)) {
      const arg = /\bdelay\s*\(([^)]*)\)/.exec(line)?.[1]?.trim() ?? "";
      if (!/^0L?$/.test(arg)) {
        issues.push({ rule: "kotlin/no-timers", file: rel, line: lineNo, message: "non-zero delay() timer is forbidden in Kotlin source" });
      }
    }
    if (/(?<![A-Za-z0-9_.])\b(?:println|print)\s*\(/.test(line)) {
      issues.push({ rule: "kotlin/no-print", file: rel, line: lineNo, message: "println()/print() is forbidden in Kotlin source" });
    }
    if (/System\.getenv\s*\(\s*"[^"]*(?:SECRET|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|API_KEY|TOKEN|AUTH)[^"]*"\s*\)\s*\?:\s*"[^"]+"/i.test(raw)) {
      issues.push({ rule: "kotlin/secrets", file: rel, line: lineNo, message: "hardcoded fallback default for secret environment variable is forbidden" });
    }
    if (/\b(?:rawQuery|execSQL|executeQuery|executeUpdate)\s*\([^)]*"[^"]*\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^"]*\$[A-Za-z_{]/i.test(raw)) {
      issues.push({ rule: "kotlin/sql-injection", file: rel, line: lineNo, message: "SQL string interpolation is forbidden; use bound parameters" });
    }
    checkSecretLogLine(secretVars, line, raw, /\b(?:println|print|Log\.[diewv]|logger\.\w+)\s*\(/, "kotlin/secret-log", rel, lineNo, issues);
  }

  if (!isTest) {
    checkCStyleFunctionLengths(codeLines, /\bfun\s+(?:<[^>]+>\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/, "kotlin/max-lines", rel, issues);
  }
}

function lintSwiftOwner(ownerDir: string): PolyglotLintResult {
  return lintSimpleOwner(ownerDir, "swift", ".swift", lintSwiftFile);
}

function lintKotlinOwner(ownerDir: string): PolyglotLintResult {
  return lintSimpleOwner(ownerDir, "kotlin", ".kt", lintKotlinFile);
}

/** Fast, zero-external-dependency static policy linter for Rust, Solana, Python, Solidity, Swift, and Kotlin owners. */
export async function lintPolyglotOwner(ownerDir: string, lang: TargetLang): Promise<PolyglotLintResult> {
  const resolvedOwnerDir = path.resolve(ownerDir);
  if (!fs.existsSync(resolvedOwnerDir)) {
    return summarize(lang, []);
  }
  switch (lang) {
    case "python":
      return lintPythonOwner(resolvedOwnerDir);
    case "rust":
    case "solana":
      return lintRustOwner(resolvedOwnerDir, lang);
    case "solidity":
      return lintSolidityOwner(resolvedOwnerDir);
    case "swift":
      return lintSwiftOwner(resolvedOwnerDir);
    case "kotlin":
      return lintKotlinOwner(resolvedOwnerDir);
    case "vibelang":
    case "ts":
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
