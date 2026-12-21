import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { onPath } from "./run.ts";

export interface PythonContract {
  dfy: string;
  lines: string[];
  requires: number;
  crosshair: string;
  clauses: [number, number, boolean][];
}

// eslint-disable-next-line no-control-regex
export function pythonText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^_\u007f-\^_]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function pythonSource(value: string): string {
  // Directive-line scoped: only a line whose cleaned form carries a #@
  // directive is spelling-normalised; string literals on other lines
  // (ZWJ, variation selectors) keep their exact bytes.
  return value.split("\n").map((line) => {
    const cleaned = line.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^H\u000b\^L\^N-\^_\u007f-\^_]/gu, "")
    const trimmed = cleaned.trimStart()
    return trimmed.startsWith("#@") || trimmed.startsWith("# @") ? cleaned : line
  }).join("\n")
}

export function hasPythonDirective(bytes: Buffer): boolean {
  return pythonSource(bytes.toString("utf8")).split("\n").some((line) => {
    const trimmed = line.trimStart();
    return trimmed.startsWith("#@") || trimmed.startsWith("# @");
  });
}

const lower = String.raw`
import ast, io, json, re, sys, tokenize

def reject(msg, node=None):
    line = getattr(node, "lineno", 1)
    raise SystemExit(f"{line}: {msg}")

def annotation(node, parent):
    if not isinstance(node, ast.Name) or node.id not in ("int", "bool"):
        reject("annotate each parameter and return value with int or bool", node or parent)
    return node.id

def expr(node, names, expected):
    text, kind = typed(node, names)
    if kind != expected:
        reject(f"expected {expected}, got {kind} in {ast.unparse(node)[:100]}. Use explicit comparisons for Boolean conditions", node)
    return text

def typed(node, names):
    def sub(x, kind):
        return expr(x, names, kind)
    if isinstance(node, ast.Name):
        if node.id not in names:
            reject(f"unknown name {node.id}. Use parameters, or result in #@ ensures", node)
        return names[node.id]
    if isinstance(node, ast.Constant) and type(node.value) in (int, bool):
        return str(node.value).lower(), type(node.value).__name__
    if isinstance(node, ast.BinOp):
        a, b = sub(node.left, "int"), sub(node.right, "int")
        op = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*"}.get(type(node.op))
        if op:
            return f"({a} {op} {b})", "int"
        if isinstance(node.op, (ast.FloorDiv, ast.Mod)):
            fn = "PyDiv" if isinstance(node.op, ast.FloorDiv) else "PyMod"
            helpers.add(fn)
            return f"{fn}({a}, {b})", "int"
    if isinstance(node, ast.UnaryOp):
        if isinstance(node.op, ast.Not):
            return "(!" + sub(node.operand, "bool") + ")", "bool"
        if isinstance(node.op, ast.USub):
            return "(-" + sub(node.operand, "int") + ")", "int"
    if isinstance(node, ast.BoolOp):
        op = " && " if isinstance(node.op, ast.And) else " || "
        return "(" + op.join(sub(x, "bool") for x in node.values) + ")", "bool"
    if isinstance(node, ast.Compare):
        left, kind = typed(node.left, names)
        terms = []
        for cmp, rhs in zip(node.ops, node.comparators):
            op = {ast.Eq: "==", ast.NotEq: "!=", ast.Lt: "<", ast.Gt: ">", ast.LtE: "<=", ast.GtE: ">="}.get(type(cmp))
            if not op:
                reject("use ==, !=, <, >, <= or >= for comparisons", node)
            right = sub(rhs, kind)
            terms.append(f"({left} {op} {right})")
            left = right
        return "(" + " && ".join(terms) + ")", "bool"
    if isinstance(node, ast.IfExp):
        cond = sub(node.test, "bool")
        yes, kind = typed(node.body, names)
        return f"(if {cond} then {yes} else {sub(node.orelse, kind)})", kind
    reject(f"unsupported Python expression {ast.unparse(node)[:100]}. Use integer arithmetic, comparisons or conditionals", node)

def block(stmts, names, ret):
    first, *rest = stmts
    if isinstance(first, ast.Return) and first.value and not rest:
        return expr(first.value, names, ret)
    if isinstance(first, ast.If) and not (rest and first.orelse):
        if not (first.orelse or rest):
            reject("every branch must return a value. Add an else or a final return", first)
        cond = expr(first.test, names, "bool")
        yes, no = block(first.body, names, ret), block(first.orelse or rest, names, ret)
        return f"(if {cond} then {yes} else {no})"
    reject("only return and complete if/elif/else branches are supported", first)

data = sys.stdin.buffer.read()
notes = {}
try:
    if tokenize.detect_encoding(io.BytesIO(data).readline)[0] != "utf-8":
        reject("contracts require UTF-8 Python source")
    source = data.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n")
    previous = 0
    for token in tokenize.generate_tokens(io.StringIO(source).readline):
        if token.type == tokenize.NEWLINE:
            previous = token.end[0]
        if token.type == tokenize.COMMENT:
            note = token.string
            if re.match(r"# @[ \t]*(?:requires|ensures)\b", note):
                note = "#@" + note[3:]
            if note.startswith("#@"):
                notes[token.start[0]] = (note, previous)
    if not notes:
        print("null")
        sys.exit(0)
    compile(source, "<contract>", "exec")
    tree = ast.parse(source)
except SyntaxError as err:
    raise SystemExit(f"{err.lineno or 1}: invalid Python source. {err.msg}")
except tokenize.TokenError as err:
    raise SystemExit(f"{err.args[1][0]}: invalid Python source. {err.args[0]}")
seen, helpers, lines, out, required = set(), set(), [], [], 0
bridge, clauses = ["from runpy import run_path", f"_impl = run_path({sys.argv[1]!r})", ""], []
for fn in tree.body:
    if not isinstance(fn, ast.FunctionDef) or fn.decorator_list or getattr(fn, "type_params", []):
        reject("a contracted module must contain only plain functions", fn)
    args = fn.args
    if fn.name in seen or fn.name in ("int", "bool") or args.vararg or args.kwarg or args.defaults or args.kwonlyargs:
        reject("expected a unique function and required positional parameters", fn)
    seen.add(fn.name)
    params = args.posonlyargs + args.args
    names = {p.arg: (f"p{i}", annotation(p.annotation, p)) for i, p in enumerate(params)}
    if "result" in names:
        reject("result is reserved for the return value", fn)
    ret = annotation(fn.returns, fn)
    signature = ", ".join(f"{alias}: {kind}" for alias, kind in names.values())
    name = f"Py{len(seen)}"
    arguments = ", ".join(alias for alias, _ in names.values())
    call = f"{name}({arguments})"
    bridge.extend([f"def check_{name}_{fn.name}({signature}) -> {ret}:", '    """'])
    lines.append(f"def {fn.name}({ast.unparse(args)}) -> {ret}")
    pre, post = [], []
    for lineno in range(fn.lineno + 1, fn.body[0].lineno):
        if lineno not in notes:
            continue
        note, previous = notes.pop(lineno)
        if previous < fn.lineno:
            raise SystemExit(f"{lineno}: move this contract to its own line after the signature of {fn.name}")
        fields = note[2:].strip().split(maxsplit=1)
        if len(fields) != 2 or fields[0] not in ("requires", "ensures") or "#" in fields[1]:
            raise SystemExit(f"{lineno}: expected #@ requires or #@ ensures with one expression")
        kind, text = fields
        try:
            formula = ast.parse(text, mode="eval").body
        except SyntaxError as err:
            raise SystemExit(f"{lineno}: invalid #@ {kind} in {fn.name}. {err.msg}")
        ast.increment_lineno(formula, lineno - 1)
        lines.append(f"{fn.name}: {note}")
        if kind == "requires":
            pre.append("  requires " + expr(formula, names, "bool"))
        else:
            post.append("  ensures " + expr(formula, dict(names, result=(call, ret)), "bool"))
        for item in ast.walk(formula):
            if isinstance(item, ast.Name):
                item.id = "__return__" if item.id == "result" else names[item.id][0]
        bridge.append("    " + ("pre" if kind == "requires" else "post") + ": " + ast.unparse(formula))
        clauses.append((len(bridge), lineno, kind == "ensures"))
    bridge.extend(['    """', f"    return _impl[{fn.name!r}]({arguments})", ""])
    if not post:
        reject("missing #@ ensures before the first statement of " + fn.name, fn)
    required += len(pre)
    if pre:
        feasible = " && ".join("(" + p.removeprefix("  requires ") + ")" for p in pre)
        if signature:
            kinds = {"int": "PyInt", "bool": "PyBool"}
            terms = [f"{kinds[kind]}({alias})" for alias, kind in names.values()]
            feasible = f"exists {signature} :: " + " && ".join([*terms, feasible])
        out.extend([f"lemma {name}_feasible_ensures()", "  ensures " + feasible, "{", "}", ""])
    out.extend([f"function {name}({signature}): {ret}", *pre, "{", "  " + block(fn.body, names, ret), "}", "",
                f"lemma {name}_ensures({signature})", *pre, *post, "{", "}", ""])
if notes or not seen:
    raise SystemExit(f"{min(notes, default=1)}: unconsumed Python contract. Put each #@ clause between the function signature and its first statement")
if required:
    out.extend(["ghost predicate PyInt(x: int) { true }", "ghost predicate PyBool(x: bool) { true }", ""])
for name, body in [("PyDiv", "if y < 0 then (-x) / (-y) else x / y"),
                   ("PyMod", "if y < 0 then -((-x) % (-y)) else x % y")]:
    if name in helpers:
        out.extend([f"function {name}(x: int, y: int): int", "  requires y != 0", "{", "  " + body, "}", ""])
print(json.dumps(dict(dfy="\n".join(out), lines=lines, requires=required, crosshair="\n".join(bridge), clauses=clauses)))
`;

export function pythonContract(root: string, owner: string, file: string, code: string): PythonContract | undefined {
  // Paths are not directive text: root/owner/file reach path.resolve and
  // cwd byte-for-byte (a ZWNJ, tab or trailing space can be a real name).
  code = pythonSource(code);
  const win = process.platform === "win32";
  const local = [owner, root].flatMap((dir) => ["python3", "python"].map((name) =>
    path.join(dir, ".venv", win ? "Scripts" : "bin", win ? `${name}.exe` : name)));
  const python = local.find((exe) => fs.existsSync(exe)) ?? onPath("python3") ?? onPath("python");
  if (!python) throw new Error(`${file}: Python 3 is required to parse #@ contracts`);
  const run = spawnSync(python, ["-I", "-B", "-S", "-c", lower, path.resolve(root, file)], {
    cwd: owner, input: code, encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (run.status !== 0) throw new Error(`${file}:${run.error?.message ?? run.stderr.trim()}`);
  const data = JSON.parse(run.stdout) as Partial<PythonContract> | null;
  if (data === null) return undefined;
  if (!data || typeof data.dfy !== "string" || !data.dfy || !Array.isArray(data.lines)
      || !data.lines.every((line) => typeof line === "string") || typeof data.requires !== "number"
      || typeof data.crosshair !== "string" || !Array.isArray(data.clauses)
      || !data.clauses.every((c) => Array.isArray(c) && Number.isInteger(c[0]) && Number.isInteger(c[1]) && typeof c[2] === "boolean")) {
    throw new Error(`${file}: invalid Python contract translation`);
  }
  return { dfy: pythonSource(data.dfy), lines: data.lines.map((line) => pythonText(line)), requires: data.requires, crosshair: pythonSource(data.crosshair), clauses: data.clauses };
}
