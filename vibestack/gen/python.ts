import fs from "node:fs";
import path from "node:path";
import { SENDER, type Param, type Transition } from "./classify.ts";
import { BUILTIN, LIST_HELPERS, OPERATORS } from "./print.ts";
import { DECLASSIFY, sealing, type Sealing } from "./secrecy.ts";
import { fail, numericBounds, typeWalks, type Json, type NumericKind, type Types } from "./types.ts";
import type { Model } from "../gen.ts";
import type { EmitContext, EmitResult, EmittedFile, EvaluatedKindInstance, ModuleIR } from "../targets/types.ts";

const ARITHMETIC_OPS = new Set(["iadd", "isub", "imul", "idiv", "imod", "iuminus"]);

// eslint-disable-next-line no-control-regex
export function pyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function pySource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const pyValueIdFields = new Set(["name", "kind", "opcode", "type", "module"])
const pyValueSourceFields = new Set([])
export function pyValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (pyValueIdFields.has(field)) return pyText(value)
    if (pyValueSourceFields.has(field)) return pySource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(pyValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = pyText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (pyValueIdFields.has(field) || pyValueSourceFields.has(field)) ? field : clean
      const cleaned = pyValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function pyName(value: unknown): string {
  return typeof value === "string" ? pyText(value) : ""
}

const PY_KEYWORDS = new Set([
  "False", "None", "True", "and", "as", "assert", "async", "await", "break",
  "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
  "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not",
  "or", "pass", "raise", "return", "try", "while", "with", "yield",
]);

export function pyIdent(name: string): string {
  name = pyText(name);
  return PY_KEYWORDS.has(name) ? `${name}_` : name;
}

function pyStr(value: string): string {
  return JSON.stringify(value);
}

function safeDoc(text: string): string {
  return text.replaceAll('"""', '\\"\\"\\"').replace(/[\r\n]+/g, " ").trim();
}

function negativeInt(e: Json): Json | undefined {
  if (e.kind !== "app" || e.opcode !== "iuminus" || e.args[0].kind !== "int") return undefined;
  const v = e.args[0].value;
  return { kind: "int", id: e.id, value: typeof v === "bigint" ? -v : v === 0 ? 0 : -v };
}

function flatOp(e: Json, op: string): Json[] {
  return e.kind === "app" && e.opcode === op ? e.args.flatMap((x: Json) => flatOp(x, op)) : [e];
}

function restoreMap<V>(m: Map<string, V>, k: string, v: V | undefined): void {
  if (v === undefined) m.delete(k);
  else m.set(k, v);
}

const RUNTIME_HEADER_AND_MAP: readonly string[] = [
  "from __future__ import annotations",
  "",
  "from collections.abc import Iterator, Mapping",
  "from dataclasses import dataclass, fields, is_dataclass",
  "import json",
  "import re",
  "from typing import Any, Generic, NoReturn, Protocol, TypeVar, cast, final",
  "",
  "MIN_SAFE_INT: int = -(2**53 - 1)",
  "MAX_SAFE_INT: int = 2**53 - 1",
  '_DECIMAL_RE = re.compile(r"^(?:0|-?[1-9][0-9]*)$")',
  "",
  'K = TypeVar("K")',
  'V = TypeVar("V")',
  'T = TypeVar("T")',
  'R = TypeVar("R")',
  'S = TypeVar("S")',
  'E = TypeVar("E")',
  "",
  "",
  "def _sort_key(item: Any) -> tuple[int, Any]:",
  "    if item is None:",
  "        return (0, 0)",
  "    if type(item) is bool:",
  "        return (1, int(item))",
  "    if type(item) is int:",
  "        return (2, item)",
  "    if type(item) is str:",
  "        return (3, item)",
  "    if isinstance(item, Secret):",
  '        sec = cast("Secret[object]", item)',
  '        return (4, f"{sec!r}:{hash(sec)}")',
  "    try:",
  '        return (5, json.dumps(to_wire(item), sort_keys=True, separators=(",", ":")))',
  "    except TypeError:",
  '        return (6, f"{type(item).__name__}:{item!r}")',
  "",
  "",
  "class FrozenMap(Mapping[K, V]):",
  '    __slots__ = ("_data", "_hash", "_items")',
  "    _data: dict[K, V]",
  "    _items: tuple[tuple[K, V], ...] | None",
  "    _hash: int | None",
  "",
  "    def __init__(self, entries: Mapping[K, V] | tuple[tuple[K, V], ...] | list[tuple[K, V]] = ()) -> None:",
  "        data: dict[K, V] = dict(entries.items()) if isinstance(entries, Mapping) else dict(entries)",
  '        object.__setattr__(self, "_data", data)',
  '        object.__setattr__(self, "_items", None)',
  '        object.__setattr__(self, "_hash", None)',
  "",
  "    def _sorted_items(self) -> tuple[tuple[K, V], ...]:",
  "        items: tuple[tuple[K, V], ...] | None = self._items",
  "        if items is None:",
  "            items = tuple(sorted(self._data.items(), key=lambda kv: _sort_key(kv[0])))",
  '            object.__setattr__(self, "_items", items)',
  "        return items",
  "",
  "    def __setattr__(self, _name: str, _value: Any) -> NoReturn:",
  '        raise AttributeError("FrozenMap is immutable")',
  "",
  "    def __delattr__(self, _name: str) -> NoReturn:",
  '        raise AttributeError("FrozenMap is immutable")',
  "",
  "    def __getitem__(self, key: K) -> V:",
  "        return self._data[key]",
  "",
  "    def __iter__(self) -> Iterator[K]:",
  "        for k, _ in self._sorted_items():",
  "            yield k",
  "",
  "    def __len__(self) -> int:",
  "        return len(self._data)",
  "",
  "    def __contains__(self, key: object) -> bool:",
  "        return key in self._data",
  "",
  "    def __eq__(self, other: object) -> bool:",
  "        if isinstance(other, FrozenMap):",
  '            return self._data == cast("FrozenMap[object, object]", other)._data',
  "        return NotImplemented",
  "",
  "    def __hash__(self) -> int:",
  "        cached: int | None = self._hash",
  "        if cached is None:",
  "            cached = hash(self._sorted_items())",
  '            object.__setattr__(self, "_hash", cached)',
  "        return cached",
  "",
  "    def __repr__(self) -> str:",
  '        return f"FrozenMap({self._sorted_items()!r})"',
  "",
  "    def put(self, key: K, value: V) -> FrozenMap[K, V]:",
  "        nxt = dict(self._data)",
  "        nxt[key] = value",
  "        return FrozenMap(nxt)",
  "",
  "    def get_or(self, key: K, default: V) -> V:",
  "        return self._data[key] if key in self._data else default",
  "",
  "    def has_key(self, key: K) -> bool:",
  "        return key in self._data",
  "",
  "    def to_wire_dict(self) -> dict[str, Any]:",
  "        out: dict[str, Any] = {}",
  "        for k, v in self._sorted_items():",
  "            wire_key = str(k) if type(k) is int else k",
  "            if type(wire_key) is not str:",
  '                raise TypeError(f"map key {k!r} cannot be serialized as a JSON key")',
  "            out[wire_key] = to_wire(v)",
  "        return out",
  "",
  "    @classmethod",
  "    def __get_pydantic_core_schema__(cls, _source: Any, _handler: Any) -> Any:",
  "        from pydantic_core import core_schema",
  "",
  "        return core_schema.is_instance_schema(",
  "            cls,",
  "            serialization=core_schema.plain_serializer_function_ser_schema(lambda v: v.to_wire_dict()),",
  "        )",
];

const RUNTIME_NUM_AND_CAPABILITIES: readonly string[] = [
  "",
  "",
  "def _qdiv(a: int, b: int) -> int:",
  "    if b == 0:",
  '        raise ZeroDivisionError(f"{a} cannot be divided by zero")',
  "    q, _ = divmod(abs(a), abs(b))",
  "    return -q if (a < 0) != (b < 0) else q",
  "",
  "",
  "def _qmod(a: int, b: int) -> int:",
  "    if b == 0:",
  '        raise ZeroDivisionError(f"{a} cannot be divided by zero")',
  "    _, r = divmod(abs(a), abs(b))",
  "    return -r if a < 0 else r",
  "",
  "",
  "def _check_safe_int(v: object) -> int:",
  "    if type(v) is not int or v < MIN_SAFE_INT or v > MAX_SAFE_INT:",
  '        raise ValueError(f"expected SafeInt in [{MIN_SAFE_INT}, {MAX_SAFE_INT}], got {v!r}")',
  "    return v",
  "",
  "",
  "def _exact_safe_int(v: int) -> int:",
  "    if type(v) is not int or v < MIN_SAFE_INT or v > MAX_SAFE_INT:",
  '        raise OverflowError(f"integer result {v} is outside SafeInt bounds")',
  "    return v",
  "",
  "",
  "def _parse_decimal_int(v: object, lo: int | None = None, hi: int | None = None) -> int:",
  "    if type(v) is not str or not _DECIMAL_RE.fullmatch(v):",
  '        raise ValueError(f"expected canonical base-10 decimal string, got {v!r}")',
  "    n = int(v)",
  "    if lo is not None and n < lo:",
  '        raise ValueError(f"integer {n} is below minimum {lo}")',
  "    if hi is not None and n > hi:",
  '        raise ValueError(f"integer {n} exceeds maximum {hi}")',
  "    return n",
  "",
  "",
  "def _nth(xs: tuple[T, ...], i: int) -> T:",
  "    if type(i) is not int or i < 0 or i >= len(xs):",
  '        raise IndexError(f"list of length {len(xs)} has no index {i}")',
  "    return xs[i]",
  "",
  "",
  "def _nth_or(xs: tuple[T, ...], i: int, default: T) -> T:",
  "    return xs[i] if type(i) is int and 0 <= i < len(xs) else default",
  "",
  "",
  "def _remove_at(xs: tuple[T, ...], i: int) -> tuple[T, ...]:",
  "    return xs[:i] + xs[i + 1 :] if type(i) is int and 0 <= i < len(xs) else xs",
  "",
  "",
  "def _map_get(m: FrozenMap[K, V], key: K) -> V:",
  "    if key not in m:",
  '        raise KeyError(f"map holds nothing for {key!r}")',
  "    return m[key]",
  "",
  "",
  "@final",
  "class Secret(Generic[T]):",
  '    __slots__ = ("__label", "__value")',
  "    __value: T",
  "    __label: str",
  "",
  '    def __init__(self, value: T, label: str = "Secret") -> None:',
  '        object.__setattr__(self, "_Secret__value", value)',
  '        object.__setattr__(self, "_Secret__label", label)',
  "",
  "    def __setattr__(self, _name: str, _value: Any) -> NoReturn:",
  '        raise AttributeError("Secret is immutable")',
  "",
  "    def __delattr__(self, _name: str) -> NoReturn:",
  '        raise AttributeError("Secret is immutable")',
  "",
  "    def __repr__(self) -> str:",
  '        return f"<Secret:{self.__label}>"',
  "",
  "    def __str__(self) -> NoReturn:",
  '        raise TypeError(f"Secret ({self.__label}) cannot be converted to str")',
  "",
  "    def __format__(self, _spec: str) -> NoReturn:",
  '        raise TypeError(f"Secret ({self.__label}) cannot be formatted")',
  "",
  "    def __eq__(self, other: object) -> bool:",
  "        if isinstance(other, Secret):",
  '            other_sec = cast("Secret[object]", other)',
  "            return self.__label == other_sec.__label and bool(self.__value == other_sec.__value)",
  "        return NotImplemented",
  "",
  "    def __hash__(self) -> int:",
  "        return hash((self.__label, self.__value))",
  "",
  "    @classmethod",
  "    def __get_pydantic_core_schema__(cls, _source: Any, _handler: Any) -> Any:",
  "        from pydantic_core import core_schema",
  "",
  "        def _forbid_serialize(_value: Any) -> NoReturn:",
  '            raise TypeError("Secret cannot be serialized to JSON")',
  "",
  "        return core_schema.is_instance_schema(",
  "            cls,",
  "            serialization=core_schema.plain_serializer_function_ser_schema(_forbid_serialize),",
  "        )",
  "",
  "",
  "def _conceal_secret(value: T, label: str = \"Secret\") -> Secret[T]:",
  "    return Secret(value, label)",
  "",
  "",
  "def _reveal_secret(secret: Secret[T]) -> T:",
  '    return cast("T", getattr(secret, "_Secret__value"))',
  "",
  "",
  "class _WireAdapter(Protocol[T]):",
  "    def validate_python(self, obj: object, /) -> T: ...",
  "    def validate_json(self, data: str | bytes | bytearray, /) -> T: ...",
  "    def dump_python(self, instance: T, /) -> object: ...",
  "    def dump_json(self, instance: T, /) -> bytes: ...",
  "",
  "",
  "def _as_dict(raw: object, label: str) -> dict[object, object]:",
  "    if not isinstance(raw, dict):",
  '        raise ValueError(f"expected object for {label}")',
  '    return cast("dict[object, object]", raw)',
  "",
  "",
  "def _as_list(raw: object, label: str) -> list[object]:",
  "    if not isinstance(raw, list):",
  '        raise ValueError(f"expected list for {label}")',
  '    return cast("list[object]", raw)',
  "",
  "",
  "@final",
  "@dataclass(frozen=True, slots=True)",
  "class Valid(Generic[T]):",
  "    _value: T",
  "    _predicate: str",
  "",
  "    def as_inner(self) -> T:",
  "        return self._value",
  "",
  "    def into_inner(self) -> T:",
  "        return self._value",
  "",
  "",
  "@final",
  "@dataclass(frozen=True, slots=True)",
  "class Sender(Generic[R]):",
  "    _role: R",
  "",
  "    @property",
  "    def role(self) -> R:",
  "        return self._role",
  "",
  "",
  "def authenticated(role: R) -> Sender[R]:",
  "    return Sender(role)",
  "",
  "",
  "@final",
  "@dataclass(frozen=True, slots=True)",
  "class Accepted(Generic[S, E]):",
  "    _spec: str",
  "    _state: S",
  "    _event: E",
  "",
  "    @property",
  "    def spec(self) -> str:",
  "        return self._spec",
  "",
  "    @property",
  "    def state(self) -> S:",
  "        return self._state",
  "",
  "    @property",
  "    def event(self) -> E:",
  "        return self._event",
  "",
  "",
  "def _prove(spec: str, state: S, event: E) -> Accepted[S, E]:",
  "    return Accepted(spec, state, event)",
  "",
  "",
  "@final",
  "@dataclass(frozen=True, slots=True)",
  "class Receipt:",
  "    _spec: str",
  "    _effect: str",
  "    _event_type: str",
  "",
  "    @property",
  "    def spec(self) -> str:",
  "        return self._spec",
  "",
  "    @property",
  "    def effect(self) -> str:",
  "        return self._effect",
  "",
  "    @property",
  "    def event_type(self) -> str:",
  "        return self._event_type",
  "",
  "",
  "def file_receipt(accepted: Accepted[Any, Any], effect: str) -> Receipt:",
  '    ev_type = getattr(accepted.event, "type", type(accepted.event).__name__)',
  "    return Receipt(accepted.spec, effect, str(ev_type))",
  "",
  "",
  "def file_debt(spec: str, effect: str, reason: str) -> Receipt:",
  '    return Receipt(spec, effect, f"debt:{reason}")',
  "",
  "",
  "_DATACLASS_WIRE_FIELDS: dict[type[Any], tuple[tuple[str, str], ...]] = {}",
  "",
  "",
  "def to_wire(value: Any) -> Any:",
  "    if isinstance(value, Secret):",
  '        raise TypeError(f"{value!r} cannot be serialized to wire JSON")',
  "    if value is None or type(value) is bool or type(value) is str:",
  "        return value",
  "    if type(value) is int:",
  "        if value < MIN_SAFE_INT or value > MAX_SAFE_INT:",
  "            return str(value)",
  "        return value",
  "    if isinstance(value, FrozenMap):",
  "        return value.to_wire_dict()",
  "    if isinstance(value, frozenset):",
  '        return [to_wire(x) for x in sorted(cast("frozenset[object]", value), key=_sort_key)]',
  "    if isinstance(value, tuple):",
  '        return [to_wire(x) for x in cast("tuple[object, ...]", value)]',
  "    if is_dataclass(value) and not isinstance(value, type):",
  "        cls = type(value)",
  "        fmap = _DATACLASS_WIRE_FIELDS.get(cls)",
  "        if fmap is None:",
  "            wire_names: dict[str, str] = getattr(cls, \"_wire_fields\", {})",
  "            fmap = tuple((f.name, wire_names.get(f.name, f.name)) for f in fields(cls))",
  "            _DATACLASS_WIRE_FIELDS[cls] = fmap",
  "        return {wire_name: to_wire(getattr(value, attr_name)) for attr_name, wire_name in fmap}",
  "    if isinstance(value, list):",
  '        return [to_wire(x) for x in cast("list[object]", value)]',
  "    if isinstance(value, dict):",
  '        return {str(k): to_wire(v) for k, v in cast("dict[object, object]", value).items()}',
  '    raise TypeError(f"unsupported wire value: {type(value).__name__}")',
  "",
  "",
  "def to_wire_json(value: Any) -> str:",
  '    return json.dumps(to_wire(value), separators=(",", ":"))',
  "",
  "",
  "def from_wire(raw: str | bytes) -> Any:",
  "    return json.loads(raw)",
  "",
  "",
  "__all__ = [",
  '    "MIN_SAFE_INT",',
  '    "MAX_SAFE_INT",',
  '    "_sort_key",',
  '    "FrozenMap",',
  '    "_qdiv",',
  '    "_qmod",',
  '    "_check_safe_int",',
  '    "_exact_safe_int",',
  '    "_parse_decimal_int",',
  '    "_nth",',
  '    "_nth_or",',
  '    "_remove_at",',
  '    "_map_get",',
  '    "Secret",',
  '    "_conceal_secret",',
  '    "_reveal_secret",',
  '    "_WireAdapter",',
  '    "_as_dict",',
  '    "_as_list",',
  '    "Valid",',
  '    "Sender",',
  '    "authenticated",',
  '    "Accepted",',
  '    "_prove",',
  '    "Receipt",',
  '    "file_receipt",',
  '    "file_debt",',
  '    "to_wire",',
  '    "to_wire_json",',
  '    "from_wire",',
  "]",
  "",
];

export function pythonMachineRuntime(): string {
  return [...RUNTIME_HEADER_AND_MAP, ...RUNTIME_NUM_AND_CAPABILITIES].join("\n");
}

interface PyModuleContext {
  readonly ir: ModuleIR;
  readonly types: Types;
  readonly seal: Sealing;
  readonly anonRecs: Map<string, { name: string; rec: Json }>;
  readonly opaqueCallers: Set<string>;
  readonly usedRuntime: Set<string>;
  readonly usedDataclassReplace: { value: boolean };
  readonly usedReduce: { value: boolean };
  readonly usedProtocol: { value: boolean };
  readonly usedNewType: { value: boolean };
  readonly usedLiteral: { value: boolean };
  readonly usedFinal: { value: boolean };
  readonly usedDataclass: { value: boolean };
}

function computeOpaqueCallers(ir: ModuleIR): Set<string> {
  if (!ir.roles.opaques.length) return new Set();
  const opaqueNames = new Set(ir.roles.opaques.map((o) => o.name));
  const calls = new Map<string, Set<string>>();
  const walk = (e: Json, sink: Set<string>): void => {
    if (!e || typeof e !== "object") return;
    if (e.kind === "let") {
      walk(e.opdef.expr, sink);
      walk(e.expr, sink);
      return;
    }
    if (e.kind === "lambda") {
      walk(e.expr, sink);
      return;
    }
    if (e.kind === "app") {
      sink.add(e.opcode);
      for (const arg of e.args) walk(arg, sink);
    }
  };
  for (const d of ir.funs) {
    const s = new Set<string>();
    walk(d.expr.expr, s);
    calls.set(d.name, s);
  }
  const callers = new Set<string>(opaqueNames);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [fn, callees] of calls) {
      if (callers.has(fn)) continue;
      for (const c of callees) {
        if (callers.has(c)) {
          callers.add(fn);
          changed = true;
          break;
        }
      }
    }
  }
  return callers;
}

function pyTypeName(ctx: PyModuleContext, d: Json): string {
  const base = pyIdent(d.base ?? d.name);
  return d.module === ctx.ir.name ? base : `_mod_${d.module}.${base}`;
}

function ensureAnonRec(ctx: PyModuleContext, rec: Json): string {
  const key = ctx.types.shape(rec);
  const existing = ctx.anonRecs.get(key);
  if (existing) return existing.name;
  const name = `_Rec_${ctx.anonRecs.size}`;
  ctx.anonRecs.set(key, { name, rec });
  ctx.usedDataclass.value = true;
  return name;
}

function pyType(ctx: PyModuleContext, t0: Json): string {
  const { types } = ctx;
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    return pyTypeName(ctx, d);
  }
  if (t0.kind === "const") {
    const d = types.typedef(t0.name);
    return pyTypeName(ctx, d);
  }
  const t = types.resolve(t0);
  if (t.kind === "int") return "int";
  if (t.kind === "bool") return "bool";
  if (t.kind === "str") return "str";
  if (t.kind === "list") return `tuple[${pyType(ctx, t.elem)}, ...]`;
  if (t.kind === "set") return `frozenset[${pyType(ctx, types.setElem(t))}]`;
  if (t.kind === "fun") {
    ctx.usedRuntime.add("FrozenMap");
    return `FrozenMap[${pyType(ctx, t.arg)}, ${pyType(ctx, t.res)}]`;
  }
  const d = types.named(t);
  if (d) return pyTypeName(ctx, d);
  if (t.kind === "rec") return ensureAnonRec(ctx, t);
  return fail(`unsupported Quint type kind for Python: ${t.kind}`);
}

function variantClassName(ctx: PyModuleContext, owner: Json, tagName: string): string {
  const base = pyIdent(owner.base ?? owner.name);
  const cls = `${base}_${tagName}`;
  return owner.module === ctx.ir.name ? cls : `_mod_${owner.module}.${cls}`;
}

function emitRecordClass(ctx: PyModuleContext, className: string, rec: Json, extraTag?: string): string[] {
  ctx.usedDataclass.value = true;
  const fs = ctx.types.fields(rec);
  const wireMapEntries: string[] = [];
  const lines: string[] = [
    "@dataclass(frozen=True, slots=True)",
    `class ${className}:`,
  ];
  for (const f of fs) {
    const attr = pyIdent(f.fieldName);
    if (attr !== f.fieldName) wireMapEntries.push(`${pyStr(attr)}: ${pyStr(f.fieldName)}`);
    lines.push(`    ${attr}: ${pyType(ctx, f.fieldType)}`);
  }
  if (extraTag !== undefined) {
    ctx.usedLiteral.value = true;
    lines.push(`    tag: Literal[${pyStr(extraTag)}] = ${pyStr(extraTag)}`);
  }
  if (!fs.length && extraTag === undefined) {
    lines.push("    pass");
  }
  if (wireMapEntries.length) {
    lines.push(`    _wire_fields: ClassVar[dict[str, str]] = {${wireMapEntries.join(", ")}}`);
  }
  return lines;
}

function emitTypedef(ctx: PyModuleContext, d: Json, docLine: string): string[] {
  const { types } = ctx;
  const t = d.type;
  const name = pyIdent(d.name);
  const out: string[] = [];
  if (docLine) out.push(`# ${docLine}`);
  if (types.isSecret({ kind: "const", name: d.name })) {
    ctx.usedRuntime.add("Secret");
    ctx.usedNewType.value = true;
    let innerType: string;
    if (types.tagged(t)) {
      const variants: string[] = [];
      for (const f of types.fields(t)) {
        const cls = `${name}__${f.fieldName}`;
        const carried = types.payload(f);
        out.push(...emitRecordClass(ctx, cls, carried ?? { kind: "rec", fields: { fields: [] } }, f.fieldName), "");
        variants.push(cls);
      }
      innerType = variants.join(" | ");
    } else if (t.kind === "sum") {
      ctx.usedLiteral.value = true;
      innerType = `Literal[${types.fields(t).map((f) => pyStr(f.fieldName)).join(", ")}]`;
    } else if (t.kind === "rec") {
      const recCls = `_${name}_Inner`;
      out.push(...emitRecordClass(ctx, recCls, t), "");
      innerType = recCls;
    } else {
      innerType = pyType(ctx, t);
    }
    out.push(`${name} = NewType(${pyStr(name)}, Secret[${innerType}])`);
    return out;
  }
  if (types.tagged(t)) {
    const variantNames: string[] = [];
    for (const f of types.fields(t)) {
      const cls = `${name}_${f.fieldName}`;
      const carried = types.payload(f);
      out.push(...emitRecordClass(ctx, cls, carried ?? { kind: "rec", fields: { fields: [] } }, f.fieldName), "");
      variantNames.push(cls);
    }
    out.push(`type ${name} = ${variantNames.join(" | ")}`);
    return out;
  }
  if (t.kind === "sum") {
    ctx.usedLiteral.value = true;
    const lits = types.fields(t).map((f) => pyStr(f.fieldName)).join(", ");
    out.push(`type ${name} = Literal[${lits}]`);
    return out;
  }
  if (t.kind === "rec") {
    out.push(...emitRecordClass(ctx, name, t));
    return out;
  }
  if (t.kind === "int" || t.kind === "str" || t.kind === "bool") {
    const base = t.kind === "int" ? "int" : t.kind === "str" ? "str" : "bool";
    out.push(`type ${name} = ${base}`);
    return out;
  }
  out.push(`type ${name} = ${pyType(ctx, t)}`);
  return out;
}

function secretLabelOf(types: Types, t: Json | undefined): string {
  if (!t || t.kind !== "const") return "Secret";
  const d = types.typedef(t.name);
  return d.base ?? d.name;
}

interface ExprPrinter {
  body(e: Json, params: Json[], resultSlot?: Json): string[];
  constant(e: Json, slot?: Json): string;
}

interface PrinterHelpers {
  readonly ctx: PyModuleContext;
  readonly ex: (e: Json, slot?: Json) => string;
  readonly pyLambda: (params: Json[], bodyExpr: Json, negate?: boolean) => string;
  readonly pyTuple: (items: string[]) => string;
  readonly pairs: (args: Json[], rec?: Json) => string;
  readonly unroll: (e: Json, rec?: Json) => { base: Json; updates: string[] };
  readonly ref: (name: string) => string;
  readonly renamed: Map<string, string>;
  readonly matchedAs: Map<string, string>;
  readonly getSlot: () => Json | undefined;
}

function printCollectionOrCallApp(h: PrinterHelpers, e: Json): string {
  const { ctx, ex, pyLambda, pyTuple, pairs, unroll, ref, renamed, matchedAs, getSlot } = h;
  const { ir, types, opaqueCallers, usedRuntime } = ctx;
  const { fields, resolve, payload, tagged, ownerOf, named } = types;
  const typeOf = ir.typeOf;
  const a: Json[] = e.args;
  const op: string = e.opcode;
  const currentSlot = getSlot();

  switch (op) {
    case "List": {
      const listType = currentSlot && resolve(currentSlot).kind === "list" ? resolve(currentSlot) : resolve(typeOf(e.id));
      return pyTuple(a.map((x) => ex(x, listType.elem)));
    }
    case "append": {
      const listType = currentSlot && resolve(currentSlot).kind === "list" ? resolve(currentSlot) : resolve(typeOf(e.id));
      return `((${ex(a[0])}) + (${ex(a[1], listType.elem)},))`;
    }
    case "concat": return `((${ex(a[0])}) + (${ex(a[1])}))`;
    case "length": return `len(${ex(a[0])})`;
    case "nth":
      usedRuntime.add("_nth");
      return `_nth(${ex(a[0])}, ${ex(a[1])})`;
    case "head":
      usedRuntime.add("_nth");
      return `_nth(${ex(a[0])}, 0)`;
    case "tail": return `(${ex(a[0])})[1:]`;
    case "select": {
      const pred = a[1].kind === "lambda" ? pyLambda(a[1].params, a[1].expr) : ex(a[1]);
      return `tuple(filter(${pred}, ${ex(a[0])}))`;
    }
    case "foldl": {
      const [acc, item] = a[2].kind === "lambda" ? a[2].params : [];
      const which = acc?.name.match(LIST_HELPERS ? new RegExp(`^std_(${Object.keys(LIST_HELPERS).join("|")})_`) : /$^/)?.[1] ?? "";
      const inner = a[2].expr?.args?.[1];
      if (which === "every") return `all((${pyLambda([item], inner)})(_x) for _x in ${ex(a[0])})`;
      if (which === "some") return `any((${pyLambda([item], inner)})(_x) for _x in ${ex(a[0])})`;
      if (which === "listMap") return `tuple((${pyLambda([item], inner)})(_x) for _x in ${ex(a[0])})`;
      if (which === "includes") {
        const elemType = resolve(typeOf(a[0].id)).elem;
        return `((${ex(inner.args[1], elemType)}) in (${ex(a[0])}))`;
      }
      ctx.usedReduce.value = true;
      const reducer = a[2].kind === "lambda" ? pyLambda(a[2].params, a[2].expr) : ex(a[2]);
      return `reduce(${reducer}, ${ex(a[0])}, ${ex(a[1])})`;
    }
    case "Map": {
      usedRuntime.add("FrozenMap");
      const mapType = currentSlot && resolve(currentSlot).kind === "fun" ? resolve(currentSlot) : resolve(typeOf(e.id));
      if (!a.length) return "FrozenMap()";
      const entries = a.map((pair) => `(${ex(pair.args[0], mapType.arg)}, ${ex(pair.args[1], mapType.res)})`);
      return `FrozenMap(${pyTuple(entries)})`;
    }
    case "put":
    case "set": {
      const mapType = resolve(typeOf(a[0].id));
      return `(${ex(a[0])}).put(${ex(a[1], mapType.arg)}, ${ex(a[2], mapType.res)})`;
    }
    case "get": {
      usedRuntime.add("_map_get");
      const mapType = resolve(typeOf(a[0].id));
      return `_map_get(${ex(a[0])}, ${ex(a[1], mapType.arg)})`;
    }
    case "keys":
      return fail("a map cannot be listed or iterated; use `m.keys().contains(k)`");
    case "Set": {
      const setType = currentSlot && resolve(currentSlot).kind === "set" ? resolve(currentSlot) : resolve(typeOf(e.id));
      const elemType = types.setElem(setType);
      if (!a.length) return "frozenset()";
      return `frozenset(${pyTuple(a.map((x) => ex(x, elemType)))})`;
    }
    case "matchVariant": {
      if (a[0].kind !== "name") fail("`match` must be on a name; bind the value with `val` first");
      const subject = ex(a[0]);
      const subjType = resolve(typeOf(a[0].id));
      const isTagged = tagged(subjType);
      const owner = isTagged ? named(subjType, "sum") : undefined;
      const arms: { test?: string; body: string }[] = [];
      for (let i = 1; i < a.length; i += 2) {
        const tagName: string = a[i].value;
        const binder = a[i + 1].params[0]?.name;
        const bound = Boolean(binder && binder !== "_");
        const outer = bound ? [renamed.get(binder), matchedAs.get(binder)] : [];
        if (bound) { renamed.set(binder, subject); matchedAs.set(binder, tagName); }
        const armBody = ex(a[i + 1].expr, currentSlot);
        if (bound) { restoreMap(renamed, binder, outer[0]); restoreMap(matchedAs, binder, outer[1]); }
        const test = tagName === "_"
          ? undefined
          : isTagged && owner
            ? `isinstance(${subject}, ${variantClassName(ctx, owner, tagName)})`
            : `(${subject} == ${pyStr(tagName)})`;
        arms.push({ test, body: armBody });
      }
      const last = arms.pop()!;
      return arms.reduceRight((rest, arm) => `((${arm.body}) if (${arm.test}) else (${rest}))`, last.body);
    }
    default: break;
  }

  if (ir.variants.has(op)) {
    const owner = ownerOf(op);
    const tagName = op.split("::").pop()!;
    const variantField = fields(owner.type).find((f: Json) => f.fieldName === tagName);
    const carried = variantField ? payload(variantField) : undefined;
    const { base, updates } = unroll(a[0], carried);
    if (base.kind === "name" && matchedAs.get(base.name) === tagName) {
      if (!updates.length) return renamed.get(base.name)!;
      ctx.usedDataclassReplace.value = true;
      return `replace(${renamed.get(base.name)!}, ${updates.join(", ")})`;
    }
    if (a[0].kind !== "app" || a[0].opcode !== "Rec") {
      fail(`${op}(...): give the record field by field, or update the matched value`);
    }
    const cls = variantClassName(ctx, owner, tagName);
    return `${cls}(${pairs(a[0].args, carried)})`;
  }

  const [setOrMap, itemOrKey] = op === "in" ? [a[1], a[0]] : [a[0], a[1]];
  if ((op === "contains" || op === "in") && setOrMap.kind === "app" && setOrMap.opcode === "keys") {
    const mType = resolve(typeOf(setOrMap.args[0].id));
    return `((${ex(itemOrKey, mType.arg)}) in (${ex(setOrMap.args[0])}))`;
  }

  switch (op) {
    case "contains":
    case "in": {
      const sType = resolve(typeOf(setOrMap.id));
      return `((${ex(itemOrKey, types.setElem(sType))}) in (${ex(setOrMap)}))`;
    }
    case "size": return `len(${ex(a[0])})`;
    case "union": return `((${ex(a[0])}) | (${ex(a[1])}))`;
    case "intersect": return `((${ex(a[0])}) & (${ex(a[1])}))`;
    case "exclude": return `((${ex(a[0])}) - (${ex(a[1])}))`;
    case "subseteq": return `((${ex(a[0])}) <= (${ex(a[1])}))`;
    case "filter": {
      const pred = a[1].kind === "lambda" ? pyLambda(a[1].params, a[1].expr) : ex(a[1]);
      return `frozenset(filter(${pred}, ${ex(a[0])}))`;
    }
    case "forall": {
      const pred = a[1].kind === "lambda" ? pyLambda(a[1].params, a[1].expr) : ex(a[1]);
      return `all((${pred})(_x) for _x in ${ex(a[0])})`;
    }
    case "exists": {
      const pred = a[1].kind === "lambda" ? pyLambda(a[1].params, a[1].expr) : ex(a[1]);
      return `any((${pred})(_x) for _x in ${ex(a[0])})`;
    }
    case "map": {
      const fn = a[1].kind === "lambda" ? pyLambda(a[1].params, a[1].expr) : ex(a[1]);
      return `frozenset((${fn})(_x) for _x in ${ex(a[0])})`;
    }
    default: break;
  }

  const args = a.map((arg) => ex(arg));
  if (ir.roles.opaques.some((o) => o.name === op)) {
    return `opaque.${pyIdent(op)}(${args.join(", ")})`;
  }
  if (opaqueCallers.has(op)) {
    args.push("opaque");
  }
  return `${ref(op)}(${args.join(", ")})`;
}

function createPyPrinter(ctx: PyModuleContext): ExprPrinter {
  const { ir, types, seal, usedRuntime } = ctx;
  const { fields, resolve, tagged, ownerOf, named, isSecret } = types;
  const typeOf = ir.typeOf;
  const definitions = new Set([...ir.localNames, ...ir.cameFrom.keys()]);
  const renamed = new Map<string, string>();
  const matchedAs = new Map<string, string>();
  let locals = new Map<string, string>();
  let localCounter = 0;
  let currentSlot: Json | undefined;

  const ref = (name: string): string => {
    if (locals.has(name)) return locals.get(name)!;
    if (ir.localNames.has(name)) return pyIdent(name);
    if (ir.cameFrom.has(name)) {
      const mod = ir.cameFrom.get(name)!;
      const base = name.split("::").pop()!;
      return `_mod_${mod}.${pyIdent(base)}`;
    }
    return pyIdent(name);
  };

  const withSlot = <T>(slot: Json | undefined, fn: () => T): T => {
    const outer = currentSlot;
    currentSlot = slot;
    try { return fn(); } finally { currentSlot = outer; }
  };

  const scoped = <T>(names: string[], fn: () => T): T => {
    const outer = locals;
    locals = new Map([...outer, ...names.map((n) => [n, pyIdent(n)] as const)]);
    try { return fn(); } finally { locals = outer; }
  };

  const declaredRec = (e: Json, slot?: Json): { name: string; rec: Json } | undefined => {
    if (slot) {
      if (slot.kind === "const") {
        const d = types.typedef(slot.name);
        if (resolve(d.type).kind === "rec") {
          const recName = isSecret(slot) ? `_${pyIdent(d.base ?? d.name)}_Inner` : pyTypeName(ctx, d);
          return { name: recName, rec: resolve(d.type) };
        }
      }
      if (resolve(slot).kind === "rec") {
        const d = named(slot, "rec");
        return d ? { name: pyTypeName(ctx, d), rec: resolve(d.type) } : { name: ensureAnonRec(ctx, resolve(slot)), rec: resolve(slot) };
      }
    }
    const inf = ir.inferred(e.id);
    if (!inf) return undefined;
    const d = named(inf, "rec");
    if (d) return { name: pyTypeName(ctx, d), rec: resolve(d.type) };
    const r = resolve(inf);
    return r.kind === "rec" ? { name: ensureAnonRec(ctx, r), rec: r } : undefined;
  };

  const fieldTypeOf = (rec: Json | undefined, name: string): Json | undefined =>
    rec && rec.kind === "rec" ? fields(rec).find((f) => f.fieldName === name)?.fieldType : undefined;

  const wrapSealed = (e: Json, text: string, slot?: Json): string => {
    let out = text;
    if (seal.reveal.has(e.id)) {
      usedRuntime.add("_reveal_secret");
      out = `_reveal_secret(${out})`;
    }
    if (seal.conceal.has(e.id)) {
      usedRuntime.add("_conceal_secret");
      const secretType = slot ?? ir.inferred(e.id);
      const label = secretLabelOf(types, secretType);
      out = `_conceal_secret(${out}, ${pyStr(label)})`;
      if (secretType && types.isSecret(secretType)) {
        const d = types.typedef(secretType.name);
        out = `${pyTypeName(ctx, d)}(${out})`;
      }
    }
    return out;
  };

  const ex = (e: Json, slot?: Json): string => {
    const rendered = withSlot(slot, () => printExpr(e));
    const kind = types.numericKind(slot);
    if ((kind === "int" || kind === "SafeInt") && e.kind === "app" && ARITHMETIC_OPS.has(e.opcode)) {
      usedRuntime.add("_exact_safe_int");
      return wrapSealed(e, `_exact_safe_int(${rendered})`, slot);
    }
    return wrapSealed(e, rendered, slot);
  };

  const pairs = (args: Json[], rec?: Json): string => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i += 2) {
      const fName: string = args[i].value;
      const fType = fieldTypeOf(rec, fName);
      out.push(`${pyIdent(fName)}=${ex(args[i + 1], fType)}`);
    }
    return out.join(", ");
  };

  const unroll = (e: Json, rec?: Json): { base: Json; updates: string[] } => {
    const updates: string[] = [];
    let cur = e;
    for (; cur.kind === "app" && cur.opcode === "with"; cur = cur.args[0]) {
      const fName: string = cur.args[1].value;
      const fType = fieldTypeOf(rec, fName);
      updates.unshift(`${pyIdent(fName)}=${ex(cur.args[2], fType)}`);
    }
    return { base: cur, updates };
  };

  const pyLambda = (params: Json[], bodyExpr: Json, negate = false): string => {
    const hidden = params.map((p) => [p.name, renamed.get(p.name), matchedAs.get(p.name)] as const);
    for (const [n] of hidden) { renamed.delete(n); matchedAs.delete(n); }
    const rendered = scoped(params.map((p) => p.name), () => (negate ? `(not (${ex(bodyExpr)}))` : ex(bodyExpr)));
    for (const [n, r, m] of hidden) { restoreMap(renamed, n, r); restoreMap(matchedAs, n, m); }
    return `lambda ${params.map((p) => pyIdent(p.name)).join(", ")}: ${rendered}`;
  };

  const pyTuple = (items: string[]): string => {
    if (items.length === 0) return "()";
    if (items.length === 1) return `(${items[0]},)`;
    return `(${items.join(", ")})`;
  };

  const printApp = (e: Json): string => {
    const a: Json[] = e.args;
    const op: string = e.opcode;
    if (!OPERATORS.has(op) && !BUILTIN.test(op) && !ir.variants.has(op) && !definitions.has(op)) {
      if (ir.simulatorOnly.has(op)) fail(`\`${op}\` is for the simulator only and cannot be used in a definition`);
      fail(`\`${op}\` is not supported in Python codegen`);
    }
    const neg = negativeInt(e);
    if (neg) return String(neg.value);

    const binOps: Record<string, string> = {
      iadd: "+", isub: "-", imul: "*",
      ilt: "<", ilte: "<=", igt: ">", igte: ">=",
      eq: "==", neq: "!=",
    };
    if (binOps[op]) {
      if (op === "eq" || op === "neq") {
        const bare = (x: Json) => x.kind === "name" && ir.variants.has(x.name) && !locals.has(x.name) && tagged(ownerOf(x.name).type);
        const lone = a.findIndex(bare);
        if (lone >= 0) {
          const other = ex(a[1 - lone]);
          const tagLit = pyStr(a[lone].name.split("::").pop()!);
          return `((${other}).tag ${binOps[op]} ${tagLit})`;
        }
      }
      return `(${ex(a[0])} ${binOps[op]} ${ex(a[1])})`;
    }

    const builtin = op.match(BUILTIN)?.[1];
    if (builtin === "getOr") {
      const mType = resolve(typeOf(a[0].id));
      return `(${ex(a[0])}).get_or(${ex(a[1], mType.arg)}, ${ex(a[2], mType.res)})`;
    }
    if (builtin === "nthOr") {
      usedRuntime.add("_nth_or");
      const elem = resolve(typeOf(a[0].id)).elem;
      return `_nth_or(${ex(a[0])}, ${ex(a[1])}, ${ex(a[2], elem)})`;
    }
    if (builtin === "removeAt") {
      usedRuntime.add("_remove_at");
      return `_remove_at(${ex(a[0])}, ${ex(a[1])})`;
    }

    switch (op) {
      case "iuminus": return `(-(${ex(a[0])}))`;
      case "idiv":
        usedRuntime.add("_qdiv");
        return `_qdiv(${ex(a[0])}, ${ex(a[1])})`;
      case "imod":
        usedRuntime.add("_qmod");
        return `_qmod(${ex(a[0])}, ${ex(a[1])})`;
      case "not": return `(not (${ex(a[0])}))`;
      case "and": return `(${flatOp(e, "and").map((x) => `(${ex(x)})`).join(" and ")})`;
      case "or": return `(${flatOp(e, "or").map((x) => `(${ex(x)})`).join(" or ")})`;
      case "implies": return `((not (${ex(a[0])})) or (${ex(a[1])}))`;
      case "iff": return `((${ex(a[0])}) == (${ex(a[1])}))`;
      case "ite": return `((${ex(a[1], currentSlot)}) if (${ex(a[0])}) else (${ex(a[2], currentSlot)}))`;
      case "field": {
        const base = a[0].kind === "name" && renamed.has(a[0].name) ? renamed.get(a[0].name)! : `(${ex(a[0])})`;
        return `${base}.${pyIdent(a[1].value)}`;
      }
      case "Rec": {
        const info = declaredRec(e, currentSlot);
        if (!info) return fail("cannot determine record type for Python literal");
        return `${info.name}(${pairs(a, info.rec)})`;
      }
      case "with": {
        ctx.usedDataclassReplace.value = true;
        const info = declaredRec(e, currentSlot);
        const { base, updates } = unroll(e, info?.rec);
        return `replace(${ex(base)}, ${updates.join(", ")})`;
      }
      default: break;
    }
    return printCollectionOrCallApp({
      ctx, ex, pyLambda, pyTuple, pairs, unroll, ref, renamed, matchedAs, getSlot: () => currentSlot,
    }, e);
  };

  const printExpr = (e: Json): string => {
    switch (e.kind) {
      case "int": return String(e.value);
      case "bool": return e.value ? "True" : "False";
      case "str": return pyStr(e.value);
      case "name": {
        if (!locals.has(e.name) && ir.simulatorOnly.has(e.name)) {
          fail(`\`${e.name}\` is for the simulator only and cannot be used in a definition`);
        }
        if (renamed.has(e.name)) {
          fail(`\`${e.name}\` is what a match arm carries; use its fields instead of the value as a whole`);
        }
        if (ir.variants.has(e.name)) {
          const owner = ownerOf(e.name);
          const tagName = e.name.split("::").pop()!;
          return tagged(owner.type) ? `${variantClassName(ctx, owner, tagName)}()` : pyStr(tagName);
        }
        return ref(e.name);
      }
      case "let": {
        const localName = `_let_${localCounter++}`;
        const rhs = ex(e.opdef.expr, e.opdef.typeAnnotation);
        const outer = locals;
        locals = new Map([...outer, [e.opdef.name, localName]]);
        try {
          return `(lambda ${localName}: ${ex(e.expr, currentSlot)})(${rhs})`;
        } finally {
          locals = outer;
        }
      }
      case "lambda": return pyLambda(e.params, e.expr);
      case "app": return printApp(e);
      default: return fail(`unsupported Quint expression kind for Python: ${e.kind}`);
    }
  };

  const body = (e: Json, params: Json[], resultSlot?: Json): string[] => {
    return scoped(params.map((p) => p.name), () => {
      const lines: string[] = [];
      let cur = e;
      for (; cur.kind === "let"; cur = cur.expr) {
        if (cur.opdef.expr.kind === "lambda") fail(`local def ${cur.opdef.name} is not supported`);
        const local = `local_${localCounter++}`;
        const rhs = ex(cur.opdef.expr, cur.opdef.typeAnnotation);
        lines.push(`${local} = ${rhs}`);
        locals.set(cur.opdef.name, local);
      }
      lines.push(`return ${ex(cur, resultSlot)}`);
      return lines;
    });
  };

  const constant = (e: Json, slot?: Json): string => ex(e, slot);

  return { body, constant };
}

function numericRangeArgs(kind: NumericKind): string {
  const b = numericBounds(kind);
  const lo = b.min === undefined ? "None" : String(b.min);
  const hi = b.max === undefined ? "None" : String(b.max);
  return `${lo}, ${hi}`;
}

function decodeExpr(ctx: PyModuleContext, rawVar: string, t0: Json, exactExpr: string): string {
  const { types, usedRuntime } = ctx;
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    const fn = d.module === ctx.ir.name ? `_decode_${pyIdent(d.name)}` : `_mod_${d.module}._decode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${rawVar}, exact=${exactExpr})`;
  }
  if (types.isWideInt(t0)) {
    usedRuntime.add("_parse_decimal_int");
    const kind = types.numericKind(t0)!;
    return `_parse_decimal_int(${rawVar}, ${numericRangeArgs(kind)})`;
  }
  if (t0.kind === "const") {
    const d = types.typedef(t0.name);
    const fn = d.module === ctx.ir.name ? `_decode_${pyIdent(d.name)}` : `_mod_${d.module}._decode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${rawVar}, exact=${exactExpr})`;
  }
  const t = types.resolve(t0);
  if (t.kind === "int") {
    usedRuntime.add("_check_safe_int");
    return `_check_safe_int(${rawVar})`;
  }
  if (t.kind === "bool") return `_dec_bool(${rawVar})`;
  if (t.kind === "str") return `_dec_str(${rawVar})`;
  if (t.kind === "list") return `_dec_list(${rawVar}, lambda _item: ${decodeExpr(ctx, "_item", t.elem, exactExpr)})`;
  if (t.kind === "set") return `_dec_set(${rawVar}, lambda _item: ${decodeExpr(ctx, "_item", types.setElem(t), exactExpr)})`;
  if (t.kind === "fun") {
    usedRuntime.add("FrozenMap");
    const keyType = types.keyOf(t);
    let keyDec: string;
    if (keyType.kind === "str") {
      keyDec = "_dec_str(_k)";
    } else if (types.isWideInt(t.arg)) {
      usedRuntime.add("_parse_decimal_int");
      keyDec = `_parse_decimal_int(_k, ${numericRangeArgs(types.numericKind(t.arg)!)})`;
    } else if (keyType.kind === "int") {
      usedRuntime.add("_parse_decimal_int");
      usedRuntime.add("MIN_SAFE_INT");
      usedRuntime.add("MAX_SAFE_INT");
      keyDec = "_parse_decimal_int(_k, MIN_SAFE_INT, MAX_SAFE_INT)";
    } else {
      const lits = types.fields(keyType).map((f) => pyStr(f.fieldName)).join(", ");
      keyDec = `_dec_literal(_k, (${lits}${types.fields(keyType).length === 1 ? "," : ""}))`;
    }
    return `_dec_map(${rawVar}, lambda _k: ${keyDec}, lambda _v: ${decodeExpr(ctx, "_v", t.res, exactExpr)})`;
  }
  if (t.kind === "sum" && !types.tagged(t)) {
    const lits = types.fields(t).map((f) => pyStr(f.fieldName)).join(", ");
    return `_dec_literal(${rawVar}, (${lits}${types.fields(t).length === 1 ? "," : ""}))`;
  }
  const d = types.named(t);
  if (d) {
    const fn = d.module === ctx.ir.name ? `_decode_${pyIdent(d.name)}` : `_mod_${d.module}._decode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${rawVar}, exact=${exactExpr})`;
  }
  if (t.kind === "rec") {
    const cls = ensureAnonRec(ctx, t);
    return `_decode_${cls}(${rawVar}, exact=${exactExpr})`;
  }
  return fail(`cannot generate Python decoder for type kind ${t.kind}`);
}

function encodeExpr(ctx: PyModuleContext, valVar: string, t0: Json): string {
  const { types } = ctx;
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    const fn = d.module === ctx.ir.name ? `_encode_${pyIdent(d.name)}` : `_mod_${d.module}._encode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${valVar})`;
  }
  if (types.isWideInt(t0)) return `str(${valVar})`;
  if (t0.kind === "const") {
    const d = types.typedef(t0.name);
    const fn = d.module === ctx.ir.name ? `_encode_${pyIdent(d.name)}` : `_mod_${d.module}._encode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${valVar})`;
  }
  const t = types.resolve(t0);
  if (t.kind === "int") {
    ctx.usedRuntime.add("_exact_safe_int");
    return `_exact_safe_int(${valVar})`;
  }
  if (t.kind === "bool" || t.kind === "str") return valVar;
  if (t.kind === "sum" && !types.tagged(t)) return valVar;
  if (t.kind === "list") return `[${encodeExpr(ctx, "_x", t.elem)} for _x in ${valVar}]`;
  if (t.kind === "set") {
    ctx.usedRuntime.add("_sort_key");
    return `[${encodeExpr(ctx, "_x", types.setElem(t))} for _x in sorted(${valVar}, key=_sort_key)]`;
  }
  if (t.kind === "fun") {
    const keyEnc = types.keyOf(t).kind === "int" ? "str(_k)" : "_k";
    return `{${keyEnc}: ${encodeExpr(ctx, "_v", t.res)} for _k, _v in ${valVar}.items()}`;
  }
  const d = types.named(t);
  if (d) {
    const fn = d.module === ctx.ir.name ? `_encode_${pyIdent(d.name)}` : `_mod_${d.module}._encode_${pyIdent(d.base ?? d.name)}`;
    return `${fn}(${valVar})`;
  }
  if (t.kind === "rec") {
    const cls = ensureAnonRec(ctx, t);
    return `_encode_${cls}(${valVar})`;
  }
  return valVar;
}

function encodeWireReturnType(ctx: PyModuleContext, t0: Json): string {
  const { types } = ctx;
  if (types.isSecret(t0)) return "object";
  if (types.isWideInt(t0)) return "str";
  const t = types.resolve(t0);
  if (t.kind === "int") return "int";
  if (t.kind === "bool") return "bool";
  if (t.kind === "str") return "str";
  if (t.kind === "sum" && !types.tagged(t)) return "str";
  if (t.kind === "list" || t.kind === "set") return "list[Any]";
  if (t.kind === "fun" || t.kind === "rec" || types.tagged(t)) return "dict[str, Any]";
  return "object";
}

function emitRecordCodec(ctx: PyModuleContext, fnSuffix: string, clsName: string, rec: Json): string[] {
  ctx.usedRuntime.add("_as_dict");
  const fs = ctx.types.fields(rec);
  const expectedKeys = fs.map((f) => pyStr(f.fieldName)).join(", ");
  const lines: string[] = [
    `def _decode_${fnSuffix}(raw: object, *, exact: bool = True) -> ${clsName}:`,
    `    raw_dict = _as_dict(raw, ${pyStr(clsName)})`,
    "    if exact:",
    `        if set(raw_dict.keys()) != {${expectedKeys}}:` ,
    `            raise ValueError(${pyStr(`unexpected or missing fields for ${clsName}`)})`,
  ];
  const args: string[] = [];
  for (const f of fs) {
    const keyLit = pyStr(f.fieldName);
    const attr = pyIdent(f.fieldName);
    lines.push(`    if ${keyLit} not in raw_dict:`);
    lines.push(`        raise ValueError(${pyStr(`missing field ${f.fieldName} in ${clsName}`)})`);
    args.push(`${attr}=${decodeExpr(ctx, `raw_dict[${keyLit}]`, f.fieldType, "exact")}`);
  }
  lines.push(`    return ${clsName}(${args.join(", ")})`);
  lines.push("");
  lines.push(`def _encode_${fnSuffix}(val: ${clsName}) -> dict[str, Any]:`);
  const encPairs = fs.map((f) => `${pyStr(f.fieldName)}: ${encodeExpr(ctx, `val.${pyIdent(f.fieldName)}`, f.fieldType)}`);
  lines.push(`    return {${encPairs.join(", ")}}`);
  return lines;
}

function emitTypedefCodecs(ctx: PyModuleContext, d: Json): string[] {
  const { types, usedRuntime } = ctx;
  const t = d.type;
  const name = pyIdent(d.name);
  if (types.isSecret({ kind: "const", name: d.name })) {
    usedRuntime.add("_conceal_secret");
    const innerCodecs: string[] = [];
    let decodeCall: string;
    if (types.tagged(t)) {
      const innerSuffix = `${name}__inner`;
      innerCodecs.push(...emitTaggedSumCodec(ctx, innerSuffix, `${name}__`, t, "Any"), "");
      decodeCall = `_decode_${innerSuffix}(raw, exact=exact)`;
    } else if (t.kind === "rec") {
      const recCls = `_${name}_Inner`;
      innerCodecs.push(...emitRecordCodec(ctx, recCls, recCls, t), "");
      decodeCall = `_decode_${recCls}(raw, exact=exact)`;
    } else {
      decodeCall = decodeExpr(ctx, "raw", t, "exact");
    }
    return [
      ...innerCodecs,
      `def _decode_${name}(raw: object, *, exact: bool = True) -> ${name}:`,
      "    try:",
      `        return ${name}(_conceal_secret(${decodeCall}, ${pyStr(d.name)}))`,
      "    except (KeyError, TypeError, ValueError):",
      `        raise ValueError(${pyStr(`invalid Secret ${d.name}`)}) from None`,
      "",
      `def _encode_${name}(_val: ${name}) -> Any:`,
      `    raise TypeError(${pyStr(`Secret ${d.name} cannot be serialized to wire JSON`)})`,
    ];
  }
  if (types.tagged(t)) {
    return emitTaggedSumCodec(ctx, name, `${name}_`, t, name);
  }
  if (t.kind === "rec") {
    return emitRecordCodec(ctx, name, name, t);
  }
  if (t.kind === "sum") {
    const lits = types.fields(t).map((f) => pyStr(f.fieldName)).join(", ");
    const tup = `(${lits}${types.fields(t).length === 1 ? "," : ""})`;
    return [
      `def _decode_${name}(raw: object, *, exact: bool = True) -> ${name}:`,
      "    _ = exact",
      `    return _dec_literal(raw, ${tup})`,
      "",
      `def _encode_${name}(val: ${name}) -> str:`,
      "    return val",
    ];
  }
  const isWide = types.isWideInt({ kind: "const", name: d.name });
  const decBody = isWide
    ? (usedRuntime.add("_parse_decimal_int"), `_parse_decimal_int(raw, ${numericRangeArgs(types.numericKind({ kind: "const", name: d.name })!)})`)
    : decodeExpr(ctx, "raw", t, "exact");
  const encRet = isWide ? "str(val)" : encodeExpr(ctx, "val", t);
  return [
    `def _decode_${name}(raw: object, *, exact: bool = True) -> ${name}:`,
    "    _ = exact",
    `    return ${decBody}`,
    "",
    `def _encode_${name}(val: ${name}) -> Any:`,
    `    return ${encRet}`,
  ];
}

function emitTaggedSumCodec(ctx: PyModuleContext, fnSuffix: string, clsPrefix: string, sumType: Json, retType: string): string[] {
  ctx.usedRuntime.add("_as_dict");
  const { types } = ctx;
  const decLines: string[] = [
    `def _decode_${fnSuffix}(raw: object, *, exact: bool = True) -> ${retType}:`,
    `    raw_dict = _as_dict(raw, ${pyStr(fnSuffix)})`,
    '    tag = raw_dict.get("tag")',
  ];
  const encLines: string[] = [
    `def _encode_${fnSuffix}(val: ${retType}) -> dict[str, Any]:`,
    "    match val:",
  ];
  for (const f of types.fields(sumType)) {
    const cls = `${clsPrefix}${f.fieldName}`;
    const carried = types.payload(f);
    const fs = carried ? types.fields(carried) : [];
    const expectedKeys = [pyStr("tag"), ...fs.map((x) => pyStr(x.fieldName))].join(", ");
    decLines.push(`    if tag == ${pyStr(f.fieldName)}:`);
    decLines.push(`        if exact and set(raw_dict.keys()) != {${expectedKeys}}:`);
    decLines.push(`            raise ValueError(${pyStr(`unexpected fields for ${cls}`)})`);
    const args: string[] = [];
    for (const field of fs) {
      const keyLit = pyStr(field.fieldName);
      decLines.push(`        if ${keyLit} not in raw_dict:`);
      decLines.push(`            raise ValueError(${pyStr(`missing field ${field.fieldName} in ${cls}`)})`);
      args.push(`${pyIdent(field.fieldName)}=${decodeExpr(ctx, `raw_dict[${keyLit}]`, field.fieldType, "exact")}`);
    }
    decLines.push(`        return ${cls}(${args.join(", ")})`);

    encLines.push(`        case ${cls}():`);
    const pairs = [
      `"tag": ${pyStr(f.fieldName)}`,
      ...fs.map((field) => `${pyStr(field.fieldName)}: ${encodeExpr(ctx, `val.${pyIdent(field.fieldName)}`, field.fieldType)}`),
    ];
    encLines.push(`            return {${pairs.join(", ")}}`);
  }
  decLines.push(`    raise ValueError(f"unknown tag {tag!r} for ${fnSuffix}")`);
  if (retType === "Any") {
    encLines.push("        case _:");
    encLines.push(`            raise TypeError(f"unexpected variant {val!r} for ${fnSuffix}")`);
  }
  return [...decLines, "", ...encLines];
}

function emitEventAndMachine(ctx: PyModuleContext, stateTypeStr: string, out: string[]): void {
  const { ir, types } = ctx;
  const { transitions, always, sender, output, admits, opaques } = ir.roles;
  const carried = (t: Transition) => t.params.filter((p) => p.name !== SENDER);
  const byParam = sender ? `, ${pyIdent(SENDER)}: ${pyType(ctx, sender)}` : "";
  const opParam = opaques.length ? ", opaque: Opaque" : "";
  const opArg = opaques.length ? ", opaque" : "";

  const eventClasses: string[] = [];
  for (const t of transitions) {
    ctx.usedDataclass.value = true;
    ctx.usedLiteral.value = true;
    const cls = `Event_${t.name}`;
    eventClasses.push(cls);
    const ps = carried(t);
    const wireMapEntries: string[] = [];
    out.push("@dataclass(frozen=True, slots=True)", `class ${cls}:`);
    for (const p of ps) {
      const attr = pyIdent(p.name);
      if (attr !== p.name) wireMapEntries.push(`${pyStr(attr)}: ${pyStr(p.name)}`);
      out.push(`    ${attr}: ${pyType(ctx, p.type)}`);
    }
    out.push(`    type: Literal[${pyStr(t.name)}] = ${pyStr(t.name)}`);
    if (wireMapEntries.length) {
      out.push(`    _wire_fields: ClassVar[dict[str, str]] = {${wireMapEntries.join(", ")}}`);
    }
    out.push("");
  }
  out.push(`type Event = ${eventClasses.join(" | ")}`, "");

  const stepRetType = output ? pyType(ctx, output.type) : stateTypeStr;
  const outputClass = output ? (types.named(output.type, "rec") ? pyTypeName(ctx, types.named(output.type, "rec")!) : ensureAnonRec(ctx, types.resolve(output.type))) : undefined;
  const wrapOut = (expr: string) => (outputClass ? `${outputClass}(state=${expr}, out=())` : expr);

  out.push(`type SpecState = ${stateTypeStr}`);
  out.push(`type SpecStepResult = ${stepRetType}`);
  if (sender) out.push(`type SpecSender = ${pyType(ctx, sender)}`);
  out.push("");

  const invUsesOpaque = always.some((a) => ctx.opaqueCallers.has(a));
  out.push(`def inv(current: ${stateTypeStr}${opaques.length ? ", opaque: Opaque | None = None" : ""}) -> bool:`);
  if (!always.length) {
    if (opaques.length) out.push("    _ = opaque");
    out.push("    return True");
  } else {
    if (invUsesOpaque) out.push('    if opaque is None:\n        raise ValueError("opaque implementation is required")');
    else if (opaques.length) out.push("    _ = opaque");
    const checks = always.map((a) => `${pyIdent(a)}(current${ctx.opaqueCallers.has(a) ? ", opaque" : ""})`);
    out.push(`    return ${checks.join(" and ")}`);
  }
  out.push("");

  const allSteps = ir.roles.steps;
  const stepInvUsesOpaque = allSteps.some((s) => ctx.opaqueCallers.has(s.name));
  const stepInvUsesVia = allSteps.some((s) => s.via);
  const stepInvUsesOut = allSteps.some((s) => s.out);
  const outKwParam = output ? `, out: ${pyType(ctx, output.out)} | None = None` : "";
  out.push(`def step_inv(prev: ${stateTypeStr}, nxt: ${stateTypeStr}${opaques.length ? ", opaque: Opaque | None = None" : ""}, *, via: str | None = None${outKwParam}) -> bool:`);
  if (!allSteps.length) {
    out.push("    _ = (prev, nxt, via)");
    if (output) out.push("    _ = out");
    if (opaques.length) out.push("    _ = opaque");
    out.push("    return True");
  } else {
    if (stepInvUsesOpaque) out.push('    if opaque is None:\n        raise ValueError("opaque implementation is required")');
    else if (opaques.length) out.push("    _ = opaque");
    if (!stepInvUsesVia) out.push("    _ = via");
    if (output && !stepInvUsesOut) out.push("    _ = out");
    const checks = allSteps.map((s) => {
      const op = ctx.opaqueCallers.has(s.name) ? ", opaque" : "";
      if (s.via && s.out) return `(via is None or out is None or ${pyIdent(s.name)}(prev, via, nxt, out${op}))`;
      if (s.via) return `(via is None or ${pyIdent(s.name)}(prev, via, nxt${op}))`;
      if (s.out) return `(out is None or ${pyIdent(s.name)}(prev, nxt, out${op}))`;
      return `${pyIdent(s.name)}(prev, nxt${op})`;
    });
    out.push(`    return ${checks.join(" and ")}`);
  }
  out.push("");

  const callArgs = (fn: string, params: string[]) => {
    const args = ["current", ...params.map((p) => (p === SENDER ? pyIdent(SENDER) : `event.${pyIdent(p)}`))];
    if (ctx.opaqueCallers.has(fn)) args.push("opaque");
    return `${pyIdent(fn)}(${args.join(", ")})`;
  };

  out.push(`def enabled(current: ${stateTypeStr}, event: Event${byParam}${opParam}) -> bool:`);
  if (opaques.length && !transitions.some((t) => t.guard && ctx.opaqueCallers.has(t.guard))) {
    out.push("    _ = opaque");
  }
  out.push("    match event:");
  for (const t of transitions) {
    out.push(`        case Event_${t.name}():`);
    out.push(`            return ${t.guard ? callArgs(t.guard, t.guardParams) : "True"}`);
  }
  out.push("");

  out.push(`def step(current: ${stateTypeStr}, event: Event${byParam}${opParam}) -> ${stepRetType}:`);
  if (opaques.length && !transitions.some((t) => ctx.opaqueCallers.has(t.name) || (t.guard && ctx.opaqueCallers.has(t.guard)))) {
    out.push("    _ = opaque");
  }
  out.push("    match event:");
  for (const t of transitions) {
    out.push(`        case Event_${t.name}():`);
    const applied = callArgs(t.name, t.params.map((p) => p.name));
    const result = t.emits ? applied : wrapOut(applied);
    if (t.guard) {
      out.push(`            return ${result} if ${callArgs(t.guard, t.guardParams)} else ${wrapOut("current")}`);
    } else {
      out.push(`            return ${result}`);
    }
  }
  out.push("");

  ctx.usedRuntime.add("_as_dict");
  out.push("def _decode_event_strict(raw: object) -> Event:");
  out.push('    raw_dict = _as_dict(raw, "Event")');
  out.push('    ev_type = raw_dict.get("type")');
  for (const t of transitions) {
    const ps = carried(t);
    out.push(`    if ev_type == ${pyStr(t.name)}:`);
    const decArgs: string[] = [];
    for (const p of ps) {
      const kLit = pyStr(p.name);
      out.push(`        if ${kLit} not in raw_dict:`);
      out.push(`            raise ValueError(${pyStr(`missing field ${p.name} for event ${t.name}`)})`);
      decArgs.push(`${pyIdent(p.name)}=${decodeExpr(ctx, `raw_dict[${kLit}]`, p.type, "False")}`);
    }
    out.push(`        return Event_${t.name}(${decArgs.join(", ")})`);
  }
  out.push('    raise ValueError(f"unknown event type {ev_type!r}")', "");

  out.push("def parse_event(raw: object) -> Event | None:");
  out.push("    try:");
  out.push("        return _decode_event_strict(raw)");
  out.push("    except (ValueError, TypeError, KeyError):");
  out.push("        return None", "");

  out.push("def encode_event(event: Event) -> dict[str, Any]:");
  out.push("    match event:");
  for (const t of transitions) {
    const ps = carried(t);
    out.push(`        case Event_${t.name}():`);
    const pairs = [
      `"type": ${pyStr(t.name)}`,
      ...ps.map((p) => `${pyStr(p.name)}: ${encodeExpr(ctx, `event.${pyIdent(p.name)}`, p.type)}`),
    ];
    out.push(`            return {${pairs.join(", ")}}`);
  }
  out.push("");

  out.push(`def parse_state(raw: object${opaques.length ? ", opaque: Opaque | None = None" : ""}) -> ${stateTypeStr} | None:`);
  out.push("    try:");
  out.push(`        parsed = ${decodeExpr(ctx, "raw", ir.roles.stateType!, "True")}`);
  out.push(`        return parsed if inv(parsed${opArg ? (invUsesOpaque ? ", opaque" : "") : ""}) else None`);
  out.push("    except (ValueError, TypeError, KeyError):");
  out.push("        return None", "");

  const encodeStateRet = encodeWireReturnType(ctx, ir.roles.stateType!);
  out.push(`def encode_state(state: ${stateTypeStr}) -> ${encodeStateRet}:`);
  out.push(`    return ${encodeExpr(ctx, "state", ir.roles.stateType!)}`, "");

  if (output) {
    out.push(`def encode_out(out_val: ${pyType(ctx, output.out)}) -> list[Any]:`);
    out.push(`    return ${encodeExpr(ctx, "out_val", output.out)}`, "");
  }

  if (sender) {
    const senderTy = pyType(ctx, sender);
    out.push(`def parse_sender(raw: object) -> ${senderTy} | None:`);
    out.push("    try:");
    out.push(`        return ${decodeExpr(ctx, "raw", sender, "True")}`);
    out.push("    except (ValueError, TypeError, KeyError):");
    out.push("        return None", "");
  }

  if (admits) {
    ctx.usedFinal.value = true;
    const entries = admits.steps.map((s) => `${pyStr(s.name)}: (${s.admitted.map(pyStr).join(", ")}${s.admitted.length === 1 ? "," : ""})`);
    out.push(`ADMITS: Final[dict[str, tuple[str, ...]]] = {${entries.join(", ")}}`, "");
  }

  const stateNamedRec = ir.roles.stateType ? types.named(ir.roles.stateType, "rec") : undefined;
  const stateClsName = stateNamedRec ? pyTypeName(ctx, stateNamedRec) : undefined;
  const eventClsTuple = `(${eventClasses.join(", ")}${eventClasses.length === 1 ? "," : ""})`;

  out.push(`def _validate_state_adapter(raw: object) -> ${stateTypeStr}:`);
  if (stateClsName) {
    out.push(`    parsed: ${stateTypeStr} = raw if isinstance(raw, ${stateClsName}) else ${decodeExpr(ctx, "raw", ir.roles.stateType!, "True")}`);
  } else {
    out.push(`    parsed: ${stateTypeStr} = ${decodeExpr(ctx, "raw", ir.roles.stateType!, "True")}`);
  }
  if (!invUsesOpaque) {
    out.push("    if not inv(parsed):");
    out.push('        raise ValueError("state violates spec invariants")');
  }
  out.push("    return parsed", "");

  out.push("def _validate_event_adapter(raw: object) -> Event:");
  out.push(`    if isinstance(raw, ${eventClsTuple}):`);
  out.push("        return raw");
  out.push("    return _decode_event_strict(raw)", "");

  ctx.usedRuntime.add("_WireAdapter");
  out.push("if TYPE_CHECKING:");
  out.push(`    STATE_ADAPTER: _WireAdapter[${stateTypeStr}] | None`);
  out.push("    EVENT_ADAPTER: _WireAdapter[Event] | None", "");
  out.push(`def _build_adapters() -> tuple[_WireAdapter[${stateTypeStr}] | None, _WireAdapter[Event] | None]:`);
  out.push("    try:");
  out.push("        from typing import Annotated as _Annotated");
  out.push("");
  out.push('        _pydantic: Any = importlib.import_module("pydantic")');
  out.push("        _BeforeValidator: Any = _pydantic.BeforeValidator");
  out.push("        _PlainSerializer: Any = _pydantic.PlainSerializer");
  out.push("        _TypeAdapter: Any = _pydantic.TypeAdapter");
  out.push("");
  out.push(`        state_adapter: _WireAdapter[${stateTypeStr}] = _TypeAdapter(`);
  out.push(`            _Annotated[${stateTypeStr}, _BeforeValidator(_validate_state_adapter), _PlainSerializer(encode_state)]`);
  out.push("        )");
  out.push("        event_adapter: _WireAdapter[Event] = _TypeAdapter(");
  out.push("            _Annotated[Event, _BeforeValidator(_validate_event_adapter), _PlainSerializer(encode_event)]");
  out.push("        )");
  out.push("        return state_adapter, event_adapter");
  out.push("    except ImportError:");
  out.push("        return None, None", "");
  out.push("def __getattr__(name: str) -> object:");
  out.push('    if name in ("STATE_ADAPTER", "EVENT_ADAPTER"):');
  out.push("        state_adapter, event_adapter = _build_adapters()");
  out.push('        globals()["STATE_ADAPTER"] = state_adapter');
  out.push('        globals()["EVENT_ADAPTER"] = event_adapter');
  out.push('        return state_adapter if name == "STATE_ADAPTER" else event_adapter');
  out.push('    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")', "");
}

function emitDecoderHelpers(codeText: string, usedRuntime: Set<string>): string[] {
  const out: string[] = [];
  if (codeText.includes("_dec_bool(")) {
    out.push(
      "def _dec_bool(raw: object) -> bool:",
      "    if type(raw) is not bool:",
      '        raise ValueError(f"expected bool, got {raw!r}")',
      "    return raw",
      "",
    );
  }
  if (codeText.includes("_dec_str(")) {
    out.push(
      "def _dec_str(raw: object) -> str:",
      "    if type(raw) is not str:",
      '        raise ValueError(f"expected str, got {raw!r}")',
      "    return raw",
      "",
    );
  }
  if (codeText.includes("_dec_literal(")) {
    out.push(
      "def _dec_literal[T: str](raw: object, allowed: tuple[T, ...]) -> T:",
      "    if type(raw) is not str:",
      '        raise ValueError(f"expected one of {allowed!r}, got {raw!r}")',
      "    for item in allowed:",
      "        if raw == item:",
      "            return item",
      '    raise ValueError(f"expected one of {allowed!r}, got {raw!r}")',
      "",
    );
  }
  if (codeText.includes("_dec_list(")) {
    usedRuntime.add("_as_list");
    out.push(
      "def _dec_list[T](raw: object, elem: Callable[[object], T]) -> tuple[T, ...]:",
      '    return tuple(elem(x) for x in _as_list(raw, "list"))',
      "",
    );
  }
  if (codeText.includes("_dec_set(")) {
    usedRuntime.add("_as_list");
    out.push(
      "def _dec_set[T](raw: object, elem: Callable[[object], T]) -> frozenset[T]:",
      "    items: list[T] = []",
      "    seen: set[T] = set()",
      '    for x in _as_list(raw, "set"):',
      "        val = elem(x)",
      "        if val in seen:",
      '            raise ValueError(f"duplicate set element {val!r}")',
      "        seen.add(val)",
      "        items.append(val)",
      "    return frozenset(items)",
      "",
    );
  }
  if (codeText.includes("_dec_map(")) {
    usedRuntime.add("_as_dict");
    usedRuntime.add("FrozenMap");
    out.push(
      "def _dec_map[K, V](raw: object, key_fn: Callable[[object], K], val_fn: Callable[[object], V]) -> FrozenMap[K, V]:",
      '    return FrozenMap([(key_fn(k), val_fn(v)) for k, v in _as_dict(raw, "map").items()])',
      "",
    );
  }
  return out;
}

export function pythonModule(ir: ModuleIR): string {
  const sealedTypes = typeWalks([...ir.typedefs], ir.name, "", true);
  const seal = sealing(
    { funs: [...ir.funs], vals: [...ir.vals], sig: ir.sig, inferred: ir.inferred, variants: new Set(ir.variants) },
    sealedTypes,
  );
  const ctx: PyModuleContext = {
    ir,
    types: sealedTypes,
    seal,
    anonRecs: new Map(),
    opaqueCallers: computeOpaqueCallers(ir),
    usedRuntime: new Set(),
    usedDataclassReplace: { value: false },
    usedReduce: { value: false },
    usedProtocol: { value: false },
    usedNewType: { value: false },
    usedLiteral: { value: false },
    usedFinal: { value: false },
    usedDataclass: { value: false },
  };

  const doc = (name: string): string => {
    const o = ir.origin(name);
    return o ? `${safeDoc(o.rule)} (${ir.source})` : "";
  };

  const bodyLines: string[] = [];
  for (const d of ir.localTypedefs) {
    bodyLines.push(...emitTypedef(ctx, d, doc(d.name)), "");
  }

  for (const s of ir.roles.subsets) {
    ctx.usedLiteral.value = true;
    bodyLines.push(`type ${pyIdent(s.name)} = Literal[${s.held.map(pyStr).join(", ")}]`, "");
  }

  for (const c of ir.roles.checks) {
    ctx.usedRuntime.add("Valid");
    const cName = pyIdent(c.name);
    const ofTy = pyType(ctx, c.of);
    bodyLines.push(
      `type ${cName} = Valid[${ofTy}]`,
      "",
      `def try_valid_${cName}(value: ${ofTy}) -> ${cName} | None:`,
      `    return Valid(value, ${pyStr(`${ir.name}.${c.predicate}`)}) if ${pyIdent(c.predicate)}(value) else None`,
      "",
    );
  }

  if (ir.roles.opaques.length) {
    ctx.usedProtocol.value = true;
    bodyLines.push("class Opaque(Protocol):");
    for (const o of ir.roles.opaques) {
      const ps = o.params.map((p) => `${pyIdent(p.name)}: ${pyType(ctx, p.type)}`).join(", ");
      bodyLines.push(`    def ${pyIdent(o.name)}(self${ps ? `, ${ps}` : ""}) -> ${pyType(ctx, o.result)}: ...`);
    }
    bodyLines.push("");
  }

  const exprPrinter = createPyPrinter(ctx);
  for (const d of ir.funs) {
    const { params, result } = ir.sig(d);
    const ret = d.typeAnnotation?.res ?? result;
    const needsOp = ctx.opaqueCallers.has(d.name);
    const paramStrs = params.map((p: Param) => `${pyIdent(p.name)}: ${pyType(ctx, p.type)}`);
    if (needsOp) paramStrs.push("opaque: Opaque");
    const comment = doc(d.name);
    if (comment) bodyLines.push(`# ${comment}`);
    bodyLines.push(`def ${pyIdent(d.name)}(${paramStrs.join(", ")}) -> ${pyType(ctx, ret)}:`);
    for (const line of exprPrinter.body(d.expr.expr, d.expr.params, ret)) {
      bodyLines.push(`    ${line}`);
    }
    bodyLines.push("");
  }

  for (const d of ir.vals) {
    const t = d.typeAnnotation ?? ir.typeOf(d.id);
    const comment = doc(d.name);
    if (comment) bodyLines.push(`# ${comment}`);
    bodyLines.push(`${pyIdent(d.name)}: ${pyType(ctx, t)} = ${exprPrinter.constant(d.expr, d.typeAnnotation ?? t)}`, "");
  }

  const codecLines: string[] = [];
  for (const d of ir.localTypedefs) {
    codecLines.push(...emitTypedefCodecs(ctx, d), "");
  }

  const machineLines: string[] = [];
  if (ir.roles.stateType) {
    const stateTypeStr = pyType(ctx, ir.roles.stateType);
    emitEventAndMachine(ctx, stateTypeStr, machineLines);
  }

  const anonClassLines: string[] = [];
  const anonCodecLines: string[] = [];
  for (const { name, rec } of ctx.anonRecs.values()) {
    anonClassLines.push(...emitRecordClass(ctx, name, rec), "");
    anonCodecLines.push(...emitRecordCodec(ctx, name, name, rec), "");
  }

  const codecFnNames: string[] = [];
  for (const line of [...anonCodecLines, ...codecLines]) {
    const m = /^def (_(?:decode|encode)_[A-Za-z0-9_]+)\(/.exec(line);
    if (m) codecFnNames.push(m[1]!);
  }
  const codecsRegistryLines: string[] = [];
  if (codecFnNames.length) {
    ctx.usedFinal.value = true;
    const codecs = [
      ...codecFnNames.map((n) => `${pyStr(n)}: ${n}`),
      ...[...ctx.anonRecs].map(([shape, { name }]) => `${pyStr(shape)}: _decode_${name}`),
    ];
    codecsRegistryLines.push(
      `_CODECS: Final[dict[str, object]] = {${codecs.join(", ")}}`,
      "",
    );
  }

  const emittedBody = [...anonClassLines, ...bodyLines, ...anonCodecLines, ...codecLines, ...codecsRegistryLines, ...machineLines];
  const bodyJoined = emittedBody.join("\n");
  const decoderLines = emitDecoderHelpers(bodyJoined, ctx.usedRuntime);
  const fullCode = [...decoderLines, ...emittedBody].join("\n");

  const imports: string[] = [
    `# GENERATED from ${ir.source} by vibestack. Do not edit: change the spec and run \`pnpm gen\`.`,
    "from __future__ import annotations",
    "",
  ];
  if (fullCode.includes("importlib.")) imports.push("import importlib");
  if (fullCode.includes("Callable[")) imports.push("from collections.abc import Callable");
  const dcImports: string[] = [];
  if (ctx.usedDataclass.value) dcImports.push("dataclass");
  if (ctx.usedDataclassReplace.value) dcImports.push("replace");
  if (dcImports.length) imports.push(`from dataclasses import ${dcImports.join(", ")}`);
  if (ctx.usedReduce.value) imports.push("from functools import reduce");

  const typingImports: string[] = [];
  if (/\bAny\b/.test(fullCode)) typingImports.push("Any");
  if (fullCode.includes("ClassVar[")) typingImports.push("ClassVar");
  if (ctx.usedFinal.value || /\bFinal\[/.test(fullCode)) typingImports.push("Final");
  if (ctx.usedLiteral.value || /\bLiteral\[/.test(fullCode)) typingImports.push("Literal");
  if (ctx.usedNewType.value || /\bNewType\(/.test(fullCode)) typingImports.push("NewType");
  if (ctx.usedProtocol.value || /\(Protocol\)/.test(fullCode)) typingImports.push("Protocol");
  if (fullCode.includes("TYPE_CHECKING")) typingImports.push("TYPE_CHECKING");
  typingImports.sort();
  if (typingImports.length) imports.push(`from typing import ${typingImports.join(", ")}`);

  const runtimeList = [...ctx.usedRuntime].sort();
  if (runtimeList.length) {
    imports.push(`from ._machine import ${runtimeList.join(", ")}`);
  }

  const importedModules = [...new Set([...ir.imports, ...ir.typeOnly])].sort();
  for (const mod of importedModules) {
    if (fullCode.includes(`_mod_${mod}.`)) {
      imports.push(`from . import ${pyIdent(mod)} as _mod_${mod}`);
    }
  }
  imports.push("");

  return [
    ...imports,
    ...decoderLines,
    ...emittedBody,
  ].join("\n");
}

function libraryLaws(ir: ModuleIR) {
  if (ir.roles.stateType) return [];
  const callsOpaque = computeOpaqueCallers(ir);
  return ir.roles.laws.filter((law) => !callsOpaque.has(law.name));
}

function strategyExpr(ir: ModuleIR, types: Types, t0: Json, modAlias: string): string {
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    const label = d.base ?? d.name;
    const inner = strategyExpr(ir, types, d.type, modAlias);
    return `${inner}.map(lambda _v: _conceal_secret(_v, ${pyStr(label)}))`;
  }
  const nk = types.numericKind(t0);
  if (nk) {
    const b = numericBounds(nk);
    if (b.min !== undefined && b.max !== undefined) {
      return `st.integers(min_value=${b.min}, max_value=${b.max})`;
    }
    return "st.integers()";
  }
  if (t0.kind === "const") {
    const d = types.typedef(t0.name);
    if (d.module === ir.name) return `st_${pyIdent(d.name)}()`;
    return `_strat_${d.module}.st_${pyIdent(d.base ?? d.name)}()`;
  }
  const t = types.resolve(t0);
  if (t.kind === "bool") return "st.booleans()";
  if (t.kind === "str") return "st.text(max_size=16)";
  if (t.kind === "list") return `st.lists(${strategyExpr(ir, types, t.elem, modAlias)}, max_size=5).map(tuple)`;
  if (t.kind === "set") return `st.frozensets(${strategyExpr(ir, types, types.setElem(t), modAlias)}, max_size=5)`;
  if (t.kind === "fun") {
    const kSt = strategyExpr(ir, types, t.arg, modAlias);
    const vSt = strategyExpr(ir, types, t.res, modAlias);
    return `st.dictionaries(${kSt}, ${vSt}, max_size=5).map(FrozenMap)`;
  }
  if (t.kind === "sum" && !types.tagged(t)) {
    const lits = types.fields(t).map((f) => pyStr(f.fieldName)).join(", ");
    return `st.sampled_from((${lits}${types.fields(t).length === 1 ? "," : ""}))`;
  }
  const d = types.named(t);
  if (d) {
    if (d.module === ir.name) return `st_${pyIdent(d.name)}()`;
    return `_strat_${d.module}.st_${pyIdent(d.base ?? d.name)}()`;
  }
  return "st.none()";
}

export function pythonStrategies(ir: ModuleIR): string {
  const sealedTypes = typeWalks([...ir.typedefs], ir.name, "", true);
  const modAlias = `_mod_${ir.name}`;
  const depModules = [...new Set([...ir.imports, ...ir.typeOnly])].sort();
  const body: string[] = [];

  for (const d of ir.localTypedefs) {
    const name = pyIdent(d.name);
    const t = d.type;
    body.push(`def st_${name}() -> st.SearchStrategy[Any]:`);
    if (sealedTypes.isSecret({ kind: "const", name: d.name })) {
      const inner = strategyExpr(ir, sealedTypes, t, modAlias);
      body.push(`    return ${inner}.map(lambda _v: ${modAlias}.${name}(_conceal_secret(_v, ${pyStr(d.name)})))`);
    } else if (sealedTypes.tagged(t)) {
      const arms = sealedTypes.fields(t).map((f) => {
        const cls = `${modAlias}.${name}_${f.fieldName}`;
        const carried = sealedTypes.payload(f);
        if (!carried) return `st.just(${cls}())`;
        const kwargs = sealedTypes.fields(carried).map((x) => `${pyIdent(x.fieldName)}=${strategyExpr(ir, sealedTypes, x.fieldType, modAlias)}`).join(", ");
        return `st.builds(${cls}, ${kwargs})`;
      });
      body.push(`    return st.one_of(${arms.join(", ")})`);
    } else if (t.kind === "rec") {
      const kwargs = sealedTypes.fields(t).map((f) => `${pyIdent(f.fieldName)}=${strategyExpr(ir, sealedTypes, f.fieldType, modAlias)}`).join(", ");
      body.push(`    return st.builds(${modAlias}.${name}${kwargs ? `, ${kwargs}` : ""})`);
    } else if (t.kind === "sum") {
      const lits = sealedTypes.fields(t).map((f) => pyStr(f.fieldName)).join(", ");
      body.push(`    return st.sampled_from((${lits}${sealedTypes.fields(t).length === 1 ? "," : ""}))`);
    } else {
      body.push(`    return ${strategyExpr(ir, sealedTypes, t, modAlias)}`);
    }
    body.push("");
  }

  if (ir.roles.stateType) {
    const arms = ir.roles.transitions.map((t) => {
      const ps = t.params.filter((p) => p.name !== SENDER);
      const cls = `${modAlias}.Event_${t.name}`;
      if (!ps.length) return `st.just(${cls}())`;
      const kwargs = ps.map((p) => `${pyIdent(p.name)}=${strategyExpr(ir, sealedTypes, p.type, modAlias)}`).join(", ");
      return `st.builds(${cls}, ${kwargs})`;
    });
    body.push("def st_event() -> st.SearchStrategy[Any]:");
    body.push(`    return st.one_of(${arms.join(", ")})`);
    body.push("");
    body.push("def st_state() -> st.SearchStrategy[Any]:");
    body.push(`    return ${strategyExpr(ir, sealedTypes, ir.roles.stateType, modAlias)}`);
    body.push("");
    if (ir.roles.sender) {
      body.push("def st_sender() -> st.SearchStrategy[Any]:");
      body.push(`    return ${strategyExpr(ir, sealedTypes, ir.roles.sender, modAlias)}`);
      body.push("");
    }
  }

  for (const law of libraryLaws(ir)) {
    const args = law.params.map((p) => strategyExpr(ir, sealedTypes, p.type, modAlias));
    body.push(
      `def st_args_${pyIdent(law.name)}() -> st.SearchStrategy[Any]:`,
      `    return st.tuples(${args.join(", ")})`,
      "",
    );
  }

  const bodyText = body.join("\n");
  const runtimeImports: string[] = [];
  if (/\bFrozenMap\b/.test(bodyText)) runtimeImports.push("FrozenMap");
  if (bodyText.includes("_conceal_secret(")) runtimeImports.push("_conceal_secret");
  const usedDeps = depModules.filter((m) => bodyText.includes(`_strat_${m}.`));
  const header: string[] = [
    `# GENERATED Hypothesis strategies from ${ir.source}. Do not edit.`,
    "from __future__ import annotations",
    "",
  ];
  if (/\bAny\b/.test(bodyText)) header.push("from typing import Any");
  if (bodyText.includes("st.")) header.push("from hypothesis import strategies as st");
  if (bodyText.includes(`${modAlias}.`)) header.push(`from . import ${pyIdent(ir.name)} as ${modAlias}`);
  if (runtimeImports.length) header.push(`from ._machine import ${runtimeImports.join(", ")}`);
  for (const m of usedDeps) header.push(`from . import ${pyIdent(m)}_strategies as _strat_${m}`);
  header.push("");

  return [...header, ...body].join("\n");
}

export function pythonSemgrepRules(models: readonly Model[]): string {
  const declassifyFns = [...new Set(models.flatMap((m) =>
    m.ir.funs.filter((f) => DECLASSIFY.test(f.name)).map((f) => pyIdent(f.name)),
  ))].sort();
  const egressPatterns = declassifyFns.length
    ? declassifyFns.map((fn) => `      - pattern: ${fn}(...)`)
    : ["      - pattern-regex: \\bdeclassify(?:To|_)[A-Za-z0-9_]+\\s*\\("];

  return [
    "# GENERATED by vibestack. Enforces machine/* capability rules in Python shells.",
    "rules:",
    "  - id: vibestack-no-capability-forgery",
    "    languages: [python]",
    "    severity: ERROR",
    "    message: Capabilities (Accepted, Secret, Valid, _prove, _conceal_secret, _reveal_secret) may only be constructed or revealed inside gen/.",
    "    paths:",
    "      exclude:",
    "        - gen/**",
    "    pattern-either:",
    "      - pattern: Accepted(...)",
    "      - pattern: _prove(...)",
    "      - pattern: Secret(...)",
    "      - pattern: _conceal_secret(...)",
    "      - pattern: _reveal_secret(...)",
    "      - pattern: Valid(...)",
    "",
    "  - id: vibestack-sender-auth-only",
    "    languages: [python]",
    "    severity: ERROR",
    "    message: Sender capabilities may only be created via authenticated(...) inside auth modules (*_auth.py or auth.py).",
    "    paths:",
    "      exclude:",
    "        - gen/**",
    "        - \"**/*_auth.py\"",
    "        - \"**/auth.py\"",
    "    pattern-either:",
    "      - pattern: authenticated(...)",
    "      - pattern: Sender(...)",
    "",
    "  - id: vibestack-no-capability-cast",
    "    languages: [python]",
    "    severity: ERROR",
    "    message: typing.cast onto Vibestack capability types (Accepted, Sender, Receipt, Secret, Valid) is forbidden.",
    "    paths:",
    "      exclude:",
    "        - gen/**",
    "    pattern-either:",
    "      - pattern: cast(Accepted, ...)",
    "      - pattern: cast(Accepted[$S, $E], ...)",
    "      - pattern: cast(Sender, ...)",
    "      - pattern: cast(Sender[$R], ...)",
    "      - pattern: cast(Receipt, ...)",
    "      - pattern: cast(Secret, ...)",
    "      - pattern: cast(Secret[$T], ...)",
    "      - pattern: cast(Valid, ...)",
    "      - pattern: cast(Valid[$T], ...)",
    "      - pattern: typing.cast(Accepted, ...)",
    "      - pattern: typing.cast(Accepted[$S, $E], ...)",
    "      - pattern: typing.cast(Sender, ...)",
    "      - pattern: typing.cast(Sender[$R], ...)",
    "      - pattern: typing.cast(Receipt, ...)",
    "      - pattern: typing.cast(Secret, ...)",
    "      - pattern: typing.cast(Secret[$T], ...)",
    "      - pattern: typing.cast(Valid, ...)",
    "      - pattern: typing.cast(Valid[$T], ...)",
    "",
    "  - id: vibestack-no-setattr-bypass",
    "    languages: [python]",
    "    severity: ERROR",
    "    message: object.__setattr__, object.__delattr__, and object.__new__ bypass frozen capability and state immutability and are forbidden outside gen/.",
    "    paths:",
    "      exclude:",
    "        - gen/**",
    "    pattern-either:",
    "      - pattern: object.__setattr__(...)",
    "      - pattern: object.__delattr__(...)",
    "      - pattern: object.__new__(...)",
    "",
    "  - id: vibestack-egress-sink-only",
    "    languages: [python]",
    "    severity: ERROR",
    "    message: Declassification functions may only be called inside dedicated egress modules (*_egress.py or egress.py).",
    "    paths:",
    "      exclude:",
    "        - gen/**",
    "        - \"**/*_egress.py\"",
    "        - \"**/egress.py\"",
    "    pattern-either:",
    ...egressPatterns,
    "",
  ].join("\n");
}

function replayTypeSchema(types: Types, modName: string, t0: Json): Record<string, unknown> {
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    return { k: "named", mod: pyIdent(d.module), fn: `_decode_${pyIdent(d.module === modName ? d.name : (d.base ?? d.name))}` };
  }
  if (types.isWideInt(t0)) {
    const b = numericBounds(types.numericKind(t0)!);
    return { k: "wide", lo: b.min === undefined ? null : b.min.toString(), hi: b.max === undefined ? null : b.max.toString() };
  }
  if (t0.kind === "const") {
    const d = types.typedef(t0.name);
    return { k: "named", mod: pyIdent(d.module), fn: `_decode_${pyIdent(d.module === modName ? d.name : (d.base ?? d.name))}` };
  }
  const t = types.resolve(t0);
  if (t.kind === "bool") return { k: "bool" };
  if (t.kind === "str") return { k: "str" };
  if (t.kind === "int") return { k: "int" };
  if (t.kind === "list") return { k: "list", elem: replayTypeSchema(types, modName, t.elem) };
  if (t.kind === "set") return { k: "set", elem: replayTypeSchema(types, modName, types.setElem(t)) };
  if (t.kind === "fun") {
    const keyType = types.keyOf(t);
    const keySchema = keyType.kind === "str"
      ? { k: "str" }
      : types.isWideInt(t.arg)
        ? replayTypeSchema(types, modName, t.arg)
        : keyType.kind === "int"
          ? { k: "safe_int_key" }
          : { k: "lit", vals: types.fields(keyType).map((f) => f.fieldName) };
    return { k: "map", key: keySchema, val: replayTypeSchema(types, modName, t.res) };
  }
  if (t.kind === "sum" && !types.tagged(t)) {
    return { k: "lit", vals: types.fields(t).map((f) => f.fieldName) };
  }
  const d = types.named(t);
  if (d) {
    return { k: "named", mod: pyIdent(d.module), fn: `_decode_${pyIdent(d.module === modName ? d.name : (d.base ?? d.name))}` };
  }
  if (t.kind === "rec") return { k: "named", mod: pyIdent(modName), fn: types.shape(t) };
  return fail(`cannot replay Python type ${t.kind}`);
}

function modelReplayMetadata(models: readonly Model[]): string {
  const entries = models.map((m) => {
    const sealedTypes = typeWalks([...m.ir.typedefs], m.ir.name, "", true);
    const hasSecretInState = m.stateType !== undefined && containsSecretType(sealedTypes, m.stateType);
    const hasSecretInEvents = m.transitions.some((t) =>
      t.params.some((p) => p.name !== SENDER && containsSecretType(sealedTypes, p.type)),
    );
    const opaqueCallers = computeOpaqueCallers(m.ir);
    const evalMeta = Object.fromEntries(m.evals.map((ev) => [ev.name, {
      pyName: pyIdent(ev.name),
      opaque: opaqueCallers.has(ev.name),
      result: replayTypeSchema(sealedTypes, m.ir.name, ev.result),
      params: ev.params.map((p) => ({
        name: p.name,
        from: p.from,
        ...(p.from === "pick" ? { schema: replayTypeSchema(sealedTypes, m.ir.name, p.type) } : {}),
      })),
    }]));
    const lawMeta = Object.fromEntries(m.laws.map((l) => [l.name, {
      pyName: pyIdent(l.name),
      opaque: opaqueCallers.has(l.name),
      params: l.params.map((p) => ({
        name: p.name,
        schema: replayTypeSchema(sealedTypes, m.ir.name, p.type),
      })),
    }]));
    return [m.name, {
      pyModule: pyIdent(m.name),
      hasState: Boolean(m.stateType),
      hasSender: Boolean(m.sender),
      hasOutput: Boolean(m.output),
      ...(m.output ? { output: replayTypeSchema(sealedTypes, m.ir.name, m.output.out) } : {}),
      hasOpaques: m.opaques.length > 0,
      opaques: m.opaques.map((o) => ({
        name: o.name,
        pyName: pyIdent(o.name),
        params: o.params.map((p) => replayTypeSchema(sealedTypes, m.ir.name, p.type)),
        result: replayTypeSchema(sealedTypes, m.ir.name, o.result),
      })),
      hasSecretInState,
      hasSecretInEvents,
      hasSecretInOutput: Boolean(m.output && containsSecretType(sealedTypes, m.output.out)),
      evals: evalMeta,
      laws: lawMeta,
    }] as const;
  });
  return JSON.stringify(Object.fromEntries(entries), null, 2);
}

function containsSecretType(types: Types, t0: Json): boolean {
  if (types.isSecret(t0)) return true;
  const t = types.resolve(t0);
  if (t.kind === "list" || t.kind === "set") return containsSecretType(types, t.elem);
  if (t.kind === "fun") return containsSecretType(types, t.arg) || containsSecretType(types, t.res);
  if (t.kind === "rec") {
    const decl = types.named(t, "rec");
    const rec = decl ? types.resolve(decl.type) : t;
    return types.fields(rec).some((f) => containsSecretType(types, f.fieldType));
  }
  if (types.tagged(t)) {
    const decl = types.named(t, "sum");
    const sum = decl ? types.resolve(decl.type) : t;
    return types.fields(sum).some((f) => Boolean(types.payload(f)) && containsSecretType(types, types.payload(f)!));
  }
  return false;
}

export function pythonReplayTest(models: readonly Model[]): string {
  const metaJson = modelReplayMetadata(models);
  return [
    "# GENERATED by vibestack. Replays Quint traces against generated Python cores.",
    "from __future__ import annotations",
    "",
    "import importlib",
    "import json",
    "import os",
    "from collections.abc import Iterable",
    "from functools import cache",
    "from pathlib import Path",
    "from typing import Any",
    "",
    "from ._machine import (",
    "    MAX_SAFE_INT,",
    "    MIN_SAFE_INT,",
    "    FrozenMap,",
    "    _as_dict,",
    "    _as_list,",
    "    _check_safe_int,",
    "    _parse_decimal_int,",
    ")",
    "",
    `_MODELS: dict[str, Any] = json.loads(${pyStr(metaJson)})`,
    "",
    "",
    "@cache",
    "def _load_mod(spec_name: str) -> Any:",
    "    meta = _MODELS[spec_name]",
    '    pkg = __package__ or "gen"',
    '    return importlib.import_module(f"{pkg}.{meta[\'pyModule\']}")',
    "",
    "",
    "@cache",
    "def _load_py_mod(py_mod: str) -> Any:",
    '    pkg = __package__ or "gen"',
    '    return importlib.import_module(f"{pkg}.{py_mod}")',
    "",
    "",
    "def _decode_wire_arg(schema: dict[str, Any], raw: object) -> Any:",
    '    kind = schema.get("k")',
    '    if kind == "bool":',
    "        if type(raw) is not bool:",
    '            raise ValueError(f"expected bool, got {raw!r}")',
    "        return raw",
    '    if kind == "str":',
    "        if type(raw) is not str:",
    '            raise ValueError(f"expected str, got {raw!r}")',
    "        return raw",
    '    if kind == "int":',
    "        return _check_safe_int(raw)",
    '    if kind == "safe_int_key":',
    "        return _parse_decimal_int(raw, MIN_SAFE_INT, MAX_SAFE_INT)",
    '    if kind == "wide":',
    '        lo_raw = schema.get("lo")',
    '        hi_raw = schema.get("hi")',
    "        lo = int(lo_raw) if lo_raw is not None else None",
    "        hi = int(hi_raw) if hi_raw is not None else None",
    "        return _parse_decimal_int(raw, lo, hi)",
    '    if kind == "lit":',
    '        allowed: list[str] = list(schema.get("vals", []))',
    "        if type(raw) is not str or raw not in allowed:",
    '            raise ValueError(f"expected one of {allowed!r}, got {raw!r}")',
    "        return raw",
    '    if kind == "list":',
    '        elem_schema: dict[str, Any] = schema["elem"]',
    '        return tuple(_decode_wire_arg(elem_schema, x) for x in _as_list(raw, "list"))',
    '    if kind == "set":',
    '        elem_schema = schema["elem"]',
    '        elements = _as_list(raw, "set")',
    "        result = frozenset(_decode_wire_arg(elem_schema, x) for x in elements)",
    "        if len(result) != len(elements):",
    '            raise ValueError("duplicate replay set element")',
    "        return result",
    '    if kind == "map":',
    '        key_schema: dict[str, Any] = schema["key"]',
    '        val_schema: dict[str, Any] = schema["val"]',
    '        return FrozenMap([(_decode_wire_arg(key_schema, k), _decode_wire_arg(val_schema, v)) for k, v in _as_dict(raw, "map").items()])',
    '    if kind == "named":',
    '        target_mod = _load_py_mod(str(schema["mod"]))',
    "        decoder: Any = target_mod._CODECS[schema[\"fn\"]]",
    "        return decoder(raw, exact=True)",
    "    raise ValueError(f\"unknown replay schema {kind!r}\")",
    "",
    "",
    "class _TraceOpaque:",
    "    def __init__(self, specs: list[dict[str, Any]], tables: dict[str, Any]) -> None:",
    "        self._tables: dict[str, tuple[dict[tuple[Any, ...], Any], Any]] = {}",
    "        for spec in specs:",
    "            table = tables[spec[\"name\"]]",
    "            rows = {",
    "                tuple(_decode_wire_arg(p, x) for p, x in zip(spec[\"params\"], keys, strict=True)): _decode_wire_arg(spec[\"result\"], value)",
    "                for keys, value in table[\"rows\"]",
    "            }",
    "            if len(rows) != len(table[\"rows\"]):",
    "                raise ValueError(f\"duplicate argument in opaque table {spec['name']}\")",
    "            self._tables[spec[\"pyName\"]] = (rows, _decode_wire_arg(spec[\"result\"], table[\"otherwise\"]))",
    "",
    "    def __getattr__(self, name: str) -> Any:",
    "        rows, otherwise = self._tables[name]",
    "        def lookup(*args: Any) -> Any:",
    "            return rows.get(args, otherwise)",
    "        return lookup",
    "",
    "",
    "def _replay_trace(spec_name: str, trace: list[dict[str, Any]], roundtrip: bool) -> None:",
    "    meta = _MODELS[spec_name]",
    "    mod = _load_mod(spec_name)",
    "    if not __debug__:",
    "        raise RuntimeError(\"Python replay requires enabled assertions\")",
    "    if not trace:",
    "        raise ValueError(f\"{spec_name}: empty trace\")",
    "    opaque = _TraceOpaque(meta[\"opaques\"], trace[0][\"tables\"]) if meta[\"hasOpaques\"] else None",
    "    s = mod.initial if meta[\"hasState\"] else None",
    "    before = s",
    "    emitted: tuple[Any, ...] = ()",
    "",
    "    if meta[\"hasState\"]:",
    "        inv_ok = mod.inv(s, opaque) if meta[\"hasOpaques\"] else mod.inv(s)",
    '        assert inv_ok, f"{spec_name}: initial state violates inv"',
    "",
    "    for step_idx, step in enumerate(trace):",
    "        event_raw = step.get(\"event\")",
    "        if event_raw is not None:",
    "            carried = dict(event_raw)",
    "            by_raw = carried.pop(\"by\", None) if meta[\"hasSender\"] else None",
    "            ev = mod.parse_event(carried)",
    '            assert ev is not None, f"{spec_name} step {step_idx}: parse_event rejected"',
    "            by_val = mod.parse_sender(by_raw) if meta[\"hasSender\"] else None",
    "            if meta[\"hasSender\"]:",
    '                assert by_val is not None, f"{spec_name} step {step_idx}: parse_sender rejected"',
    "            call_args: list[Any] = [s, ev]",
    "            if meta[\"hasSender\"]:",
    "                call_args.append(by_val)",
    "            if meta[\"hasOpaques\"]:",
    "                call_args.append(opaque)",
    '            assert mod.enabled(*call_args), f"{spec_name} step {step_idx}: enabled was False"',
    "            nxt = mod.step(*call_args)",
    "            if meta[\"hasOutput\"]:",
    "                before, s, emitted = s, nxt.state, nxt.out",
    "                expected_out = _decode_wire_arg(meta[\"output\"], step[\"out\"])",
    "                assert emitted == expected_out, f\"{spec_name} step {step_idx}: output mismatch\"",
    "                if roundtrip and not meta[\"hasSecretInOutput\"]:",
    "                    assert _decode_wire_arg(meta[\"output\"], mod.encode_out(emitted)) == emitted, f\"{spec_name} step {step_idx}: output wire roundtrip mismatch\"",
    "            else:",
    "                before, s, emitted = s, nxt, ()",
    "            inv_ok = mod.inv(s, opaque) if meta[\"hasOpaques\"] else mod.inv(s)",
    '            assert inv_ok, f"{spec_name} step {step_idx}: post-step state violates inv"',
    "            step_kwargs: dict[str, Any] = {\"via\": ev.type}",
    "            if meta[\"hasOutput\"]:",
    "                step_kwargs[\"out\"] = emitted",
    "            step_ok = mod.step_inv(before, s, opaque, **step_kwargs) if meta[\"hasOpaques\"] else mod.step_inv(before, s, **step_kwargs)",
    '            assert step_ok, f"{spec_name} step {step_idx}: post-step transition violates step_inv"',
    "            if roundtrip:",
    "                if not meta[\"hasSecretInEvents\"]:",
    "                    wire_ev = json.loads(json.dumps(mod.encode_event(ev)))",
    "                    rt_ev = mod.parse_event(wire_ev)",
    '                    assert rt_ev == ev, f"{spec_name} step {step_idx}: event wire roundtrip mismatch"',
    "                if not meta[\"hasSecretInState\"]:",
    "                    wire_s = json.loads(json.dumps(mod.encode_state(s)))",
    "                    rt_s = mod.parse_state(wire_s, opaque) if meta[\"hasOpaques\"] else mod.parse_state(wire_s)",
    '                    assert rt_s == s, f"{spec_name} step {step_idx}: state wire roundtrip mismatch"',
    "        elif step.get(\"evaluated\") is not None:",
    "            ev_info = step[\"evaluated\"]",
    "            em = meta[\"evals\"][ev_info[\"name\"]]",
    "            fn = getattr(mod, em[\"pyName\"])",
    "            picks = ev_info[\"picks\"]",
    "            fn_args: list[Any] = []",
    "            for p in em[\"params\"]:",
    "                if p[\"from\"] == \"state\":",
    "                    fn_args.append(s)",
    "                elif p[\"from\"] == \"prev\":",
    "                    fn_args.append(before)",
    "                elif p[\"from\"] == \"emitted\":",
    "                    fn_args.append(emitted)",
    "                else:",
    "                    fn_args.append(_decode_wire_arg(p[\"schema\"], picks[p[\"name\"]]))",
    "            if em[\"opaque\"]:",
    "                fn_args.append(opaque)",
    "            got = fn(*fn_args)",
    "            expected = _decode_wire_arg(em[\"result\"], ev_info[\"result\"])",
    "            assert type(got) is type(expected) and got == expected, f\"{spec_name} step {step_idx}: {em['pyName']} result mismatch\"",
    "        elif step.get(\"law\") is not None:",
    "            law_info = step[\"law\"]",
    "            lm = meta[\"laws\"][law_info[\"name\"]]",
    "            fn = getattr(mod, lm[\"pyName\"])",
    "            law_args = [_decode_wire_arg(p[\"schema\"], law_info[\"args\"][p[\"name\"]]) for p in lm[\"params\"]]",
    "            if lm[\"opaque\"]:",
    "                law_args.append(opaque)",
    "            assert fn(*law_args) is step[\"lawsHold\"], f\"{spec_name} step {step_idx}: {lm['pyName']} result mismatch\"",
    "",
    "        expected_state_raw = step.get(\"state\")",
    "        if meta[\"hasState\"] and (expected_state_raw is not None or event_raw is not None or step_idx == 0):",
    "            expected_state = mod.parse_state(expected_state_raw, opaque) if meta[\"hasOpaques\"] else mod.parse_state(expected_state_raw)",
    '            assert expected_state is not None, f"{spec_name} step {step_idx}: parse_state failed"',
    '            assert s == expected_state, f"{spec_name} step {step_idx}: state mismatch"',
    "",
    "",
    "def test_initial_invariants() -> None:",
    "    for spec_name, meta in _MODELS.items():",
    "        if meta[\"hasState\"] and not meta[\"hasOpaques\"]:",
    "            mod = _load_mod(spec_name)",
    '            assert mod.inv(mod.initial), f"{spec_name}: initial breaks inv"',
    "",
    "",
    "def replay_traces(lines: Iterable[str], roundtrip: bool) -> int:",
    "    seen = 0",
    "    for line in lines:",
    "        if not line.strip():",
    "            continue",
    "        record = json.loads(line)",
    "        for trace in [record[\"trace\"]] if \"trace\" in record else record[\"traces\"]:",
    "            _replay_trace(record[\"spec\"], trace, roundtrip)",
    "            seen += 1",
    "    if not seen:",
    "        raise ValueError(\"no Python replay traces\")",
    "    return seen",
    "",
    "",
    "def test_replay_traces() -> None:",
    "    trace_path = os.environ.get(\"VIBESTACK_REPLAY_TRACES\")",
    "    if trace_path:",
    "        with Path(trace_path).open(encoding=\"utf-8\") as traces_file:",
    "            replay_traces(traces_file, os.environ.get(\"VIBESTACK_WIRE_ROUNDTRIP\") == \"1\")",
    "",
    "",
    'if __name__ == "__main__":',
    "    test_initial_invariants()",
    "    test_replay_traces()",
    "",
    "",
    'if __name__ == "__main__":',
    "    test_initial_invariants()",
    "    test_replay_traces()",
    "",
  ].join("\n");
}

const PY_CONFORMANCE_RUNTIME = `# GENERATED by vibestack. Do not edit.
from __future__ import annotations

import asyncio
import inspect
import json
import sys
from typing import Any, Literal, Protocol, TextIO, cast, runtime_checkable

from ._machine import to_wire

type Outcome = Literal["accepted", "refused"]


@runtime_checkable
class ConformanceDriver(Protocol):
    def reset(self, keys: list[str] | None = None) -> Any: ...
    def dispatch(self, key: str, event: dict[str, Any], by: Any = None) -> Outcome: ...
    def observe(self, key: str) -> Any: ...


@runtime_checkable
class AsyncConformanceDriver(Protocol):
    async def reset(self, keys: list[str] | None = None) -> Any: ...
    async def dispatch(self, key: str, event: dict[str, Any], by: Any = None) -> Outcome: ...
    async def observe(self, key: str) -> Any: ...


def _wire_response(
    state: Any,
    *,
    outcome: Outcome | None = None,
    out: Any = None,
    receipts: Any = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"state": to_wire(state)}
    if outcome is not None:
        payload["outcome"] = outcome
    if out is not None:
        payload["out"] = to_wire(out)
    if receipts is not None:
        payload["receipts"] = to_wire(receipts)
    return payload


def _parse_request(line: str) -> dict[str, Any]:
    raw: object = json.loads(line)
    if not isinstance(raw, dict):
        raise ValueError("driver request must be a JSON object")
    return cast("dict[str, Any]", raw)


def _is_close(req: dict[str, Any]) -> bool:
    return req.get("op") == "close" or req.get("close") is True


def _is_reset(req: dict[str, Any]) -> bool:
    return (
        len(req) == 0
        or req.get("reset") is True
        or req.get("op") in ("init", "reset")
    )


def _extract_keys(req: dict[str, Any]) -> list[str] | None:
    raw_keys: object = req.get("keys")
    if isinstance(raw_keys, list):
        return [str(k) for k in cast("list[object]", raw_keys)]
    return None


def _is_async_driver(driver: Any) -> bool:
    return any(
        inspect.iscoroutinefunction(getattr(driver, attr, None))
        for attr in ("reset", "dispatch", "observe", "receive", "close")
    )


def run_driver(
    driver: ConformanceDriver | AsyncConformanceDriver,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
) -> None:
    if _is_async_driver(driver):
        run_async_driver(cast("AsyncConformanceDriver", driver), stdin=stdin, stdout=stdout)
        return
    sync_driver = cast("ConformanceDriver", driver)
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout
    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if _is_close(req):
            close_fn = getattr(sync_driver, "close", None)
            if callable(close_fn):
                close_fn()
            break
        if _is_reset(req):
            keys = _extract_keys(req)
            reset_state = sync_driver.reset(keys)
            default_key = keys[0] if keys else "default"
            state = sync_driver.observe(default_key) if reset_state is None else reset_state
            out_stream.write(json.dumps(_wire_response(state)) + "\\n")
            out_stream.flush()
            continue
        key = str(req.get("key", "default"))
        by = req.get("by")
        if "raw" in req:
            recv_fn = getattr(sync_driver, "receive", None)
            outcome: Outcome = cast("Outcome", recv_fn(key, req["raw"], by)) if callable(recv_fn) else "refused"
            state = sync_driver.observe(key)
            out_stream.write(json.dumps(_wire_response(state, outcome=outcome)) + "\\n")
            out_stream.flush()
            continue
        if "event" in req:
            ev: object = req["event"]
            if not isinstance(ev, dict):
                raise ValueError("event must be a JSON object")
            outcome = sync_driver.dispatch(key, cast("dict[str, Any]", ev), by)
            state = sync_driver.observe(key)
            out_fn = getattr(sync_driver, "observe_output", None)
            rcpt_fn = getattr(sync_driver, "observe_receipts", None)
            emitted = out_fn(key) if callable(out_fn) else None
            receipts = rcpt_fn(key) if callable(rcpt_fn) else None
            out_stream.write(
                json.dumps(_wire_response(state, outcome=outcome, out=emitted, receipts=receipts)) + "\\n"
            )
            out_stream.flush()
            continue
        raise ValueError(f"unrecognized conformance request: {req!r}")


async def _maybe_await(val: Any) -> Any:
    if inspect.isawaitable(val):
        return await val
    return val


async def _run_async_loop(
    driver: AsyncConformanceDriver,
    in_stream: TextIO,
    out_stream: TextIO,
) -> None:
    for raw_line in in_stream:
        line = raw_line.strip()
        if not line:
            continue
        req = _parse_request(line)
        if _is_close(req):
            close_fn = getattr(driver, "close", None)
            if callable(close_fn):
                await _maybe_await(close_fn())
            break
        if _is_reset(req):
            keys = _extract_keys(req)
            reset_state = await _maybe_await(driver.reset(keys))
            default_key = keys[0] if keys else "default"
            state = await _maybe_await(driver.observe(default_key)) if reset_state is None else reset_state
            out_stream.write(json.dumps(_wire_response(state)) + "\\n")
            out_stream.flush()
            continue
        key = str(req.get("key", "default"))
        by = req.get("by")
        if "raw" in req:
            recv_fn = getattr(driver, "receive", None)
            outcome: Outcome = (
                await _maybe_await(recv_fn(key, req["raw"], by)) if callable(recv_fn) else "refused"
            )
            state = await _maybe_await(driver.observe(key))
            out_stream.write(json.dumps(_wire_response(state, outcome=outcome)) + "\\n")
            out_stream.flush()
            continue
        if "event" in req:
            ev: object = req["event"]
            if not isinstance(ev, dict):
                raise ValueError("event must be a JSON object")
            outcome = await _maybe_await(driver.dispatch(key, cast("dict[str, Any]", ev), by))
            state = await _maybe_await(driver.observe(key))
            out_fn = getattr(driver, "observe_output", None)
            rcpt_fn = getattr(driver, "observe_receipts", None)
            emitted = await _maybe_await(out_fn(key)) if callable(out_fn) else None
            receipts = await _maybe_await(rcpt_fn(key)) if callable(rcpt_fn) else None
            out_stream.write(
                json.dumps(_wire_response(state, outcome=outcome, out=emitted, receipts=receipts)) + "\\n"
            )
            out_stream.flush()
            continue
        raise ValueError(f"unrecognized conformance request: {req!r}")


def run_async_driver(
    driver: AsyncConformanceDriver,
    *,
    stdin: TextIO | None = None,
    stdout: TextIO | None = None,
) -> None:
    in_stream = stdin if stdin is not None else sys.stdin
    out_stream = stdout if stdout is not None else sys.stdout
    asyncio.run(_run_async_loop(driver, in_stream, out_stream))


__all__ = [
    "Outcome",
    "ConformanceDriver",
    "AsyncConformanceDriver",
    "run_driver",
    "run_async_driver",
]
`;

function pythonModelConformance(model: Model): string {
  const modIdent = pyIdent(model.name);
  return [
    `# GENERATED conformance helpers from ${model.source}. Do not edit.`,
    "from __future__ import annotations",
    "",
    "from typing import Final",
    "",
    "from ._conformance import (",
    "    AsyncConformanceDriver,",
    "    ConformanceDriver,",
    "    Outcome,",
    "    run_async_driver,",
    "    run_driver,",
    ")",
    "from ._machine import to_wire",
    "",
    `SPEC_NAME: Final[str] = ${pyStr(model.name)}`,
    `MODULE_NAME: Final[str] = ${pyStr(modIdent)}`,
    "",
    "__all__ = [",
    '    "SPEC_NAME",',
    '    "MODULE_NAME",',
    '    "Outcome",',
    '    "ConformanceDriver",',
    '    "AsyncConformanceDriver",',
    '    "run_driver",',
    '    "run_async_driver",',
    '    "to_wire",',
    "]",
    "",
  ].join("\n");
}

const PY_MACHINE_PRELUDE = `T = TypeVar("T")
E = TypeVar("E")


@dataclass(frozen=True, slots=True)
class Ok(Generic[T]):
    value: T


@dataclass(frozen=True, slots=True)
class Err(Generic[E]):
    error: E


type Result[TVal, TErr] = Ok[TVal] | Err[TErr]


@dataclass(frozen=True, slots=True)
class NotAnEvent:
    raw: object


@dataclass(frozen=True, slots=True)
class NotAState:
    raw: object


@dataclass(frozen=True, slots=True)
class NotASender:
    raw: object


class MachineStore(Protocol):
    def load(self, key: str) -> str | None: ...
    def save(self, key: str, value: str) -> None: ...


class AsyncMachineStore(Protocol):
    async def load(self, key: str) -> str | None: ...
    async def save(self, key: str, value: str) -> None: ...


class MemoryStore:
    def __init__(self) -> None:
        self._data: dict[str, str] = {}
        self._lock = threading.RLock()

    def load(self, key: str) -> str | None:
        with self._lock:
            return self._data.get(key)

    def save(self, key: str, value: str) -> None:
        with self._lock:
            self._data[key] = value


class AsyncMemoryStore:
    def __init__(self) -> None:
        self._data: dict[str, str] = {}
        self._lock = asyncio.Lock()

    async def load(self, key: str) -> str | None:
        async with self._lock:
            return self._data.get(key)

    async def save(self, key: str, value: str) -> None:
        async with self._lock:
            self._data[key] = value


class JsonFileStore:
    def __init__(self, path: str | Path) -> None:
        self._path = Path(path)
        self._lock = threading.RLock()

    def _read_all(self) -> dict[str, str]:
        if not self._path.exists():
            return {}
        raw: object = json.loads(self._path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return {}
        return {str(k): str(v) for k, v in cast("dict[object, object]", raw).items()}

    def load(self, key: str) -> str | None:
        with self._lock:
            return self._read_all().get(key)

    def save(self, key: str, value: str) -> None:
        with self._lock:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            data = self._read_all()
            data[key] = value
            fd, tmp_name = tempfile.mkstemp(dir=str(self._path.parent), suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(data, sort_keys=True))
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_name, self._path)
            except BaseException:
                if os.path.exists(tmp_name):
                    os.unlink(tmp_name)
                raise`;

const PY_ASYNC_STORE_HELPERS = `async def _store_load(store: MachineStore | AsyncMachineStore, key: str) -> str | None:
    res = store.load(key)
    if inspect.isawaitable(res):
        return await res
    return res


async def _store_save(store: MachineStore | AsyncMachineStore, key: str, value: str) -> None:
    res = store.save(key, value)
    if inspect.isawaitable(res):
        await res`;

function machineOpenBody(hasSecretInState: boolean, hasOpaques: boolean, loadExpr: string): string[] {
  if (hasSecretInState) {
    return [
      `        _ = (cls, store${hasOpaques ? ", opaque" : ""}, key)`,
      '        raise TypeError("cannot open a persisted store for a machine whose state contains Secret values")',
    ];
  }
  return [
    `        raw = ${loadExpr}`,
    "        if raw is None:",
    `            return Ok(cls(${hasOpaques ? "opaque, " : ""}store=store, key=key))`,
    "        try:",
    "            loaded: object = json.loads(raw)",
    "        except ValueError:",
    "            return Err(NotAState(raw=raw))",
    `        parsed = _mod.parse_state(loaded${hasOpaques ? ", opaque" : ""})`,
    "        if parsed is None:",
    "            return Err(NotAState(raw=loaded))",
    `        return Ok(cls(${hasOpaques ? "opaque, " : ""}start=parsed, store=store, key=key))`,
  ];
}

function pythonMachineWrapper(model: Model): string {
  const ir = model.ir;
  const modName = pyIdent(model.name);
  const sealedTypes = typeWalks([...ir.typedefs], ir.name, "", true);
  const hasSender = Boolean(ir.roles.sender);
  const hasAdmits = Boolean(ir.roles.admits);
  const hasOutput = Boolean(ir.roles.output);
  const hasOpaques = ir.roles.opaques.length > 0;
  const hasSecretInState = ir.roles.stateType !== undefined && containsSecretType(sealedTypes, ir.roles.stateType);
  const stateTy = "_mod.SpecState";
  const stepTy = "_mod.SpecStepResult";
  const senderRoleTy = hasSender ? "_mod.SpecSender" : "object";
  const byParam = hasSender ? ", by: Sender[_mod.SpecSender]" : "";
  const byPassOpt = hasSender ? ", by=by" : "";
  const opInitParam = hasOpaques ? ", opaque: _mod.Opaque" : "";
  const opStoreField = hasOpaques ? "\n        self._opaque: _mod.Opaque = opaque" : "";
  const stateExtract = hasOutput ? "nxt.state" : "nxt";

  const senderHelper: string[] = hasSender
    ? [
        "",
        "def _is_sender(value: object) -> bool:",
        "    return isinstance(value, Sender)",
      ]
    : [];

  const senderChecks: string[] = [];
  if (hasSender) {
    senderChecks.push("        if not _is_sender(by):", "            return Err(NotASender(raw=by))");
    if (hasAdmits) {
      senderChecks.push(
        "        allowed = _mod.ADMITS.get(event.type)",
        "        if allowed is not None and by.role not in allowed:",
        "            return Err(NotAdmitted(event_type=event.type, role=by.role))",
      );
    }
  }
  const canSenderChecks: string[] = hasSender
    ? [
        "            if not _is_sender(by):",
        "                return False",
        ...(hasAdmits
          ? [
              "            allowed = _mod.ADMITS.get(event.type)",
              "            if allowed is not None and by.role not in allowed:",
              "                return False",
            ]
          : []),
      ]
    : [];

  const enabledArgs = ["self._state", "event", ...(hasSender ? ["by.role"] : []), ...(hasOpaques ? ["self._opaque"] : [])].join(", ");
  const secretStoreGuard = hasSecretInState
    ? [
        "        if store is not None:",
        '            raise TypeError("cannot attach a store to a machine whose state contains Secret values")',
      ]
    : [];
  const syncPersist = hasSecretInState
    ? '            if self._store is not None:\n                raise TypeError("cannot persist a machine whose state contains Secret values")'
    : "            if self._store is not None:\n                self._store.save(self._key, json.dumps(_mod.encode_state(next_state)))";
  const asyncPersist = hasSecretInState
    ? '            if self._store is not None:\n                raise TypeError("cannot persist a machine whose state contains Secret values")'
    : "            if self._store is not None:\n                await _store_save(self._store, self._key, json.dumps(_mod.encode_state(next_state)))";

  const syncOpenBody = machineOpenBody(hasSecretInState, hasOpaques, "store.load(key)");
  const asyncOpenBody = machineOpenBody(hasSecretInState, hasOpaques, "await _store_load(store, key)");

  return [
    `# GENERATED machine runtime from ${ir.source}. Do not edit.`,
    "from __future__ import annotations",
    "",
    "import asyncio",
    ...(!hasSecretInState ? ["import inspect"] : []),
    "import json",
    "import os",
    "import tempfile",
    "import threading",
    "from collections.abc import AsyncIterator, Callable",
    "from dataclasses import dataclass",
    "from pathlib import Path",
    "from typing import Final, Generic, Protocol, TypeVar, cast",
    "",
    `from . import ${modName} as _mod`,
    `from ._machine import ${hasSender ? "Accepted, Sender, _prove" : "Accepted, _prove"}`,
    "",
    `SPEC_NAME: Final[str] = ${pyStr(model.name)}`,
    PY_MACHINE_PRELUDE,
    ...(!hasSecretInState ? ["", "", PY_ASYNC_STORE_HELPERS] : []),
    "",
    "",
    "@dataclass(frozen=True, slots=True)",
    "class Rejected:",
    "    event: _mod.Event",
    `    state: ${stateTy}`,
    `    by: ${senderRoleTy} | None = None`,
    "",
    "",
    "@dataclass(frozen=True, slots=True)",
    "class NotAdmitted:",
    "    event_type: str",
    `    role: ${senderRoleTy}`,
    "",
    "",
    "type MachineError = Rejected | NotAnEvent | NotAState | NotASender | NotAdmitted",
    ...senderHelper,
    "",
    "",
    "class Machine:",
    `    def __init__(self${opInitParam}, *, start: ${stateTy} | None = None, store: MachineStore | None = None, key: str = "default") -> None:`,
    ...secretStoreGuard,
    `        self._state: ${stateTy} = _mod.initial if start is None else start`,
    "        self._store: MachineStore | None = store",
    "        self._key = key",
    "        self._lock = threading.RLock()",
    `        self._listeners: list[Callable[[${stateTy}], None]] = []${opStoreField}`,
    "",
    "    @classmethod",
    `    def open(cls, store: MachineStore${opInitParam}, key: str = "default") -> Result[Machine, NotAState]:`,
    ...syncOpenBody,
    "",
    `    def get(self) -> ${stateTy}:`,
    "        with self._lock:",
    "            return self._state",
    "",
    `    def can(self, event: _mod.Event${byParam}) -> bool:`,
    "        with self._lock:",
    ...canSenderChecks,
    `            return bool(_mod.enabled(${enabledArgs}))`,
    "",
    `    def send_full(self, event: _mod.Event${byParam}) -> Result[tuple[${stepTy}, Accepted[${stateTy}, _mod.Event]], MachineError]:`,
    ...senderChecks,
    "        with self._lock:",
    `            if not _mod.enabled(${enabledArgs}):`,
    `                return Err(Rejected(event=event, state=self._state${hasSender ? ", by=by.role" : ""}))`,
    `            nxt = _mod.step(${enabledArgs})`,
    `            next_state = ${stateExtract}`,
    syncPersist,
    "            self._state = next_state",
    "            accepted = _prove(SPEC_NAME, next_state, event)",
    "            listeners = list(self._listeners)",
    "        for listener in listeners:",
    "            listener(next_state)",
    "        return Ok((nxt, accepted))",
    "",
    `    def send(self, event: _mod.Event${byParam}) -> Result[Accepted[${stateTy}, _mod.Event], MachineError]:`,
    `        res = self.send_full(event${byPassOpt})`,
    "        return res if isinstance(res, Err) else Ok(res.value[1])",
    "",
    `    def receive(self, raw: object${byParam}) -> Result[Accepted[${stateTy}, _mod.Event], MachineError]:`,
    "        event = _mod.parse_event(raw)",
    `        return Err(NotAnEvent(raw=raw)) if event is None else self.send(event${byPassOpt})`,
    "",
    `    def subscribe(self, listener: Callable[[${stateTy}], None]) -> Callable[[], None]:`,
    "        with self._lock:",
    "            self._listeners.append(listener)",
    "        def _unsubscribe() -> None:",
    "            with self._lock:",
    "                if listener in self._listeners:",
    "                    self._listeners.remove(listener)",
    "        return _unsubscribe",
    "",
    "",
    "class AsyncMachine:",
    `    def __init__(self${opInitParam}, *, start: ${stateTy} | None = None, store: MachineStore | AsyncMachineStore | None = None, key: str = "default") -> None:`,
    ...secretStoreGuard,
    `        self._state: ${stateTy} = _mod.initial if start is None else start`,
    "        self._store: MachineStore | AsyncMachineStore | None = store",
    "        self._key = key",
    "        self._lock = asyncio.Lock()",
    `        self._listeners: list[Callable[[${stateTy}], None]] = []`,
    `        self._queues: set[asyncio.Queue[${stateTy}]] = set()${opStoreField}`,
    "",
    "    @classmethod",
    `    async def open(cls, store: MachineStore | AsyncMachineStore${opInitParam}, key: str = "default") -> Result[AsyncMachine, NotAState]:`,
    ...asyncOpenBody,
    "",
    `    async def get(self) -> ${stateTy}:`,
    "        async with self._lock:",
    "            return self._state",
    "",
    `    async def can(self, event: _mod.Event${byParam}) -> bool:`,
    "        async with self._lock:",
    ...canSenderChecks,
    `            return bool(_mod.enabled(${enabledArgs}))`,
    "",
    `    async def send_full(self, event: _mod.Event${byParam}) -> Result[tuple[${stepTy}, Accepted[${stateTy}, _mod.Event]], MachineError]:`,
    ...senderChecks,
    "        async with self._lock:",
    `            if not _mod.enabled(${enabledArgs}):`,
    `                return Err(Rejected(event=event, state=self._state${hasSender ? ", by=by.role" : ""}))`,
    `            nxt = _mod.step(${enabledArgs})`,
    `            next_state = ${stateExtract}`,
    asyncPersist,
    "            self._state = next_state",
    "            accepted = _prove(SPEC_NAME, next_state, event)",
    "            listeners = list(self._listeners)",
    "            queues = list(self._queues)",
    "        for listener in listeners:",
    "            listener(next_state)",
    "        for queue in queues:",
    "            queue.put_nowait(next_state)",
    "        return Ok((nxt, accepted))",
    "",
    `    async def send(self, event: _mod.Event${byParam}) -> Result[Accepted[${stateTy}, _mod.Event], MachineError]:`,
    `        res = await self.send_full(event${byPassOpt})`,
    "        return res if isinstance(res, Err) else Ok(res.value[1])",
    "",
    `    async def receive(self, raw: object${byParam}) -> Result[Accepted[${stateTy}, _mod.Event], MachineError]:`,
    "        event = _mod.parse_event(raw)",
    `        return Err(NotAnEvent(raw=raw)) if event is None else await self.send(event${byPassOpt})`,
    "",
    `    def subscribe(self, listener: Callable[[${stateTy}], None]) -> Callable[[], None]:`,
    "        self._listeners.append(listener)",
    "        def _unsubscribe() -> None:",
    "            if listener in self._listeners:",
    "                self._listeners.remove(listener)",
    "        return _unsubscribe",
    "",
    `    async def events(self) -> AsyncIterator[${stateTy}]:`,
    `        queue: asyncio.Queue[${stateTy}] = asyncio.Queue()`,
    "        self._queues.add(queue)",
    "        try:",
    "            while True:",
    "                yield await queue.get()",
    "        finally:",
    "            self._queues.discard(queue)",
    "",
    '__all__ = ["SPEC_NAME", "Ok", "Err", "Result", "Rejected", "NotAnEvent", "NotAState", "NotASender", "NotAdmitted", "MachineError", "MachineStore", "AsyncMachineStore", "MemoryStore", "AsyncMemoryStore", "JsonFileStore", "Machine", "AsyncMachine"]',
    "",
  ].join("\n");
}

function collectPyKindInstances(ctx: EmitContext, name: string, model: Model): readonly EvaluatedKindInstance[] {
  if (model.ir.evaluatedInstances && model.ir.evaluatedInstances.length > 0) {
    return model.ir.evaluatedInstances;
  }
  const held = ctx.held?.get(name);
  if (!held || !held.evaluated.length) return [];
  return held.evaluated.map((entry) => ({
    name: entry.instance.name,
    kind: entry.kind.spec.name,
    typeName: entry.instance.type.split("::").pop() ?? entry.instance.type,
    value: entry.value,
  }));
}

function pyUpperConst(name: string): string {
  const s = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toUpperCase();
  return /^[0-9]/.test(s) ? `_${s}` : s || "INSTANCE";
}

function pyFastApiPath(specPath: string): string {
  return specPath.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

function pythonKindsModule(model: Model, instances: readonly EvaluatedKindInstance[]): string {
  const endpoints = instances.filter((inst) => inst.typeName === "Endpoint" || inst.kind === "endpoint");
  const others = instances.filter((inst) => !(inst.typeName === "Endpoint" || inst.kind === "endpoint"));
  const lines: string[] = [
    `# GENERATED spec kinds from ${model.source}. Do not edit.`,
    "from __future__ import annotations",
    "",
    ...(endpoints.length > 0 ? ["import inspect", "from collections.abc import Callable, Mapping"] : []),
    "from dataclasses import dataclass",
    ...(endpoints.length > 0 ? ["from typing import Any, Final, cast", "", "from ._machine import Sender"] : ["from typing import Final"]),
    "",
  ];

  const exports: string[] = [];

  if (endpoints.length > 0) {
    exports.push("EndpointSpec", "ENDPOINTS", "bind_fastapi_router");
    lines.push(
      "@dataclass(frozen=True, slots=True)",
      "class EndpointSpec:",
      "    name: str",
      "    method: str",
      "    path: str",
      "    fastapi_path: str",
      "    does: str",
      "    as_role: str",
      "    spec: str",
      "",
    );
    const constNames: string[] = [];
    for (const ep of endpoints) {
      const val = (ep.value && typeof ep.value === "object" ? ep.value : {}) as Record<string, unknown>;
      const method = String(val.method ?? "Get").toUpperCase();
      const rawPath = String(val.path ?? "/");
      const fastapiPath = pyFastApiPath(rawPath);
      const does = String(val.does ?? "");
      const asRole = String(val.as ?? "");
      const constName = pyUpperConst(ep.name);
      constNames.push(constName);
      exports.push(constName);
      lines.push(
        `${constName}: Final[EndpointSpec] = EndpointSpec(`,
        `    name=${pyStr(ep.name)},`,
        `    method=${pyStr(method)},`,
        `    path=${pyStr(rawPath)},`,
        `    fastapi_path=${pyStr(fastapiPath)},`,
        `    does=${pyStr(does)},`,
        `    as_role=${pyStr(asRole)},`,
        `    spec=${pyStr(model.name)},`,
        ")",
        "",
      );
    }
    lines.push(
      `ENDPOINTS: Final[tuple[EndpointSpec, ...]] = (${constNames.join(", ")}${constNames.length === 1 ? "," : ""})`,
      "",
      "",
      "def bind_fastapi_router(",
      "    app_or_router: Any,",
      "    handlers: Mapping[str, Callable[..., Any]],",
      "    *,",
      "    auth: Callable[..., Any] | None = None,",
      ") -> Any:",
      '    from fastapi import Depends, HTTPException',
      "",
      "    missing = [ep.name for ep in ENDPOINTS if ep.name not in handlers]",
      "    if missing:",
      '        raise RuntimeError(f"missing FastAPI handlers for spec endpoints: {\', \'.join(missing)}")',
      "",
      "    def _make_role_guard(required_role: str) -> Callable[..., Any]:",
      "        async def _guard(sender: object = Depends(auth)) -> object:",
      '            role: object = cast("Sender[object]", sender).role if isinstance(sender, Sender) else sender',
      "            if role != required_role:",
      '                raise HTTPException(status_code=403, detail=f"role {required_role!r} required")',
      '            return cast("object", sender)',
      "",
      "        return _guard",
      "",
      "    for ep in ENDPOINTS:",
      "        handler = handlers[ep.name]",
      "        deps: list[Any] = []",
      "        if ep.as_role and auth is not None:",
      "            deps.append(Depends(_make_role_guard(ep.as_role)))",
      "        if inspect.isfunction(handler) or inspect.ismethod(handler) or callable(handler):",
      "            app_or_router.add_api_route(",
      "                ep.fastapi_path,",
      "                handler,",
      "                methods=[ep.method],",
      "                name=ep.name,",
      "                dependencies=deps or None,",
      "            )",
      "    return app_or_router",
      "",
    );
  }

  if (others.length > 0) {
    exports.push("KindInstanceSpec", "KIND_INSTANCES");
    lines.push(
      "@dataclass(frozen=True, slots=True)",
      "class KindInstanceSpec:",
      "    name: str",
      "    kind: str",
      "    type_name: str",
      "    json_value: str",
      "",
      "KIND_INSTANCES: Final[tuple[KindInstanceSpec, ...]] = (",
    );
    for (const inst of others) {
      lines.push(
        "    KindInstanceSpec(",
        `        name=${pyStr(inst.name)},`,
        `        kind=${pyStr(inst.kind)},`,
        `        type_name=${pyStr(inst.typeName)},`,
        `        json_value=${pyStr(JSON.stringify(inst.value))},`,
        "    ),",
      );
    }
    lines.push(")", "");
  }

  lines.push(`__all__ = [${exports.map(pyStr).join(", ")}]`, "");
  return lines.join("\n");
}

interface PyEmulateEntry {
  readonly service: string;
  readonly kind: string;
  readonly baseUrlEnv: string;
}

function readPyEmulateManifest(root: string): readonly PyEmulateEntry[] | undefined {
  const manifestPath = path.join(root, "emulators", "manifest.json");
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { entries?: unknown[] };
    if (!Array.isArray(raw?.entries)) return [];
    return raw.entries
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => ({
        service: String(e.service ?? ""),
        kind: String(e.kind ?? "http"),
        baseUrlEnv: String(e.baseUrlEnv ?? ""),
      }))
      .filter((e) => e.service.length > 0);
  } catch {
    return [];
  }
}

function pyEmulateEnvVar(service: string): string {
  const slug = service.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SERVICE";
  return `VIBESTACK_EMULATE_${slug}_URL`;
}

function pySnake(name: string): string {
  const s = name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return pyIdent(s || "service");
}

function pythonEmulateModule(entries: readonly PyEmulateEntry[]): string {
  const exports = ["NAMESPACE_HEADER", "EmulatedService", "SERVICES", "resolve_service_url", "EmulateClient"];
  const lines: string[] = [
    "# GENERATED from emulators/manifest.json by vibestack. Do not edit.",
    "from __future__ import annotations",
    "",
    "import json",
    "import os",
    "import urllib.request",
    "from dataclasses import dataclass",
    "from typing import Any, Final",
    "",
    'NAMESPACE_HEADER: Final[str] = "x-vibestack-namespace"',
    "",
    "",
    "@dataclass(frozen=True, slots=True)",
    "class EmulatedService:",
    "    service: str",
    "    kind: str",
    "    env_var: str",
    "    base_url_env: str",
    "",
    "",
    "SERVICES: Final[tuple[EmulatedService, ...]] = (",
  ];
  for (const entry of entries) {
    lines.push(
      "    EmulatedService(",
      `        service=${pyStr(entry.service)},`,
      `        kind=${pyStr(entry.kind)},`,
      `        env_var=${pyStr(pyEmulateEnvVar(entry.service))},`,
      `        base_url_env=${pyStr(entry.baseUrlEnv)},`,
      "    ),",
    );
  }
  lines.push(
    ")",
    "",
    "",
    "def resolve_service_url(service: str, fallback_base_url: str) -> str:",
    "    for entry in SERVICES:",
    "        if entry.service == service:",
    "            val = os.environ.get(entry.env_var)",
    "            if val:",
    "                return val",
    "            if entry.base_url_env:",
    "                alt = os.environ.get(entry.base_url_env)",
    "                if alt:",
    "                    return alt",
    "    return fallback_base_url",
    "",
  );
  for (const entry of entries) {
    const fnName = `${pySnake(entry.service)}_url`;
    exports.push(fnName);
    lines.push(
      "",
      `def ${fnName}(fallback_base_url: str) -> str:`,
      `    return resolve_service_url(${pyStr(entry.service)}, fallback_base_url)`,
      "",
    );
  }
  lines.push(
    "",
    "class EmulateClient:",
    '    def __init__(self, base_url: str, namespace: str = "default") -> None:',
    '        self.base_url = base_url.rstrip("/")',
    "        self.namespace = namespace",
    "",
    "    def headers(self) -> dict[str, str]:",
    "        return {NAMESPACE_HEADER: self.namespace}",
    "",
    "    def _request(self, method: str, endpoint: str, body: dict[str, Any] | None = None) -> Any:",
    '        url = f"{self.base_url}{endpoint}"',
    '        data = json.dumps(body).encode("utf-8") if body is not None else None',
    '        hdrs = {**self.headers(), "Content-Type": "application/json"}',
    "        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)",
    "        with urllib.request.urlopen(req, timeout=5) as resp:",
    '            text = resp.read().decode("utf-8")',
    "            return json.loads(text) if text else None",
    "",
    "    def reset(self) -> Any:",
    '        return self._request("POST", "/__control/reset", {})',
    "",
    "    def inject_fault(self, fault: dict[str, Any]) -> Any:",
    '        return self._request("POST", "/__control/fault", fault)',
    "",
    "    def recorded_requests(self) -> Any:",
    '        return self._request("GET", "/__control/requests")',
    "",
    "",
    `__all__ = [${exports.map(pyStr).join(", ")}]`,
    "",
  );
  return lines.join("\n");
}

function pythonPropertiesTest(models: readonly Model[]): string {
  const stateful = models.filter((m) => m.name !== "num" && m.stateType !== undefined);
  const secrets: { mod: string; name: string }[] = [];
  for (const m of models) {
    if (m.name === "num") continue;
    const st = typeWalks([...m.ir.typedefs], m.ir.name, "", true);
    for (const d of m.ir.localTypedefs) {
      if (st.isSecret({ kind: "const", name: d.name })) {
        secrets.push({ mod: pyIdent(m.name), name: pyIdent(d.name) });
      }
    }
  }

  const bodyLines: string[] = [];
  const settings = "@settings(max_examples=_MAX_EXAMPLES, deadline=None, derandomize=True, database=None, suppress_health_check=[HealthCheck.too_slow])";

  for (const m of models) {
    if (m.stateType !== undefined) continue;
    const modIdent = pyIdent(m.name);
    const laws = libraryLaws(m.ir);
    bodyLines.push("", `_mod_${modIdent} = _load_mod(${pyStr(modIdent)})`);
    if (laws.length) {
      bodyLines.push(`_strat_${modIdent} = _load_mod(${pyStr(`${modIdent}_strategies`)})`);
      for (const law of laws) {
        const name = pyIdent(law.name);
        bodyLines.push(
          "",
          settings,
          `@given(_strat_${modIdent}.st_args_${name}())`,
          `def test_${modIdent}_${name}(args: tuple[Any, ...]) -> None:`,
          `    assert _mod_${modIdent}.${name}(*args) is True`,
          "",
        );
      }
    } else {
      const functions = m.ir.funs.map((fn) => pyIdent(fn.name));
      bodyLines.push(
        "",
        `def test_${modIdent}_exports() -> None:`,
        `    assert _mod_${modIdent}.__name__.endswith(${pyStr(`.${modIdent}`)})`,
        ...functions.map((name) => `    assert callable(_mod_${modIdent}.${name})`),
        "",
      );
    }
  }

  for (const sec of secrets) {
    bodyLines.push(
      "",
      `def test_${sec.mod}_secret_${sec.name}_redacted() -> None:`,
      `    sec = Secret("super-secret-value-1234", ${pyStr(sec.name)})`,
      `    assert repr(sec) == ${pyStr(`<Secret:${sec.name}>`)}`,
      '    assert "super-secret-value-1234" not in repr(sec)',
      "    with pytest.raises(TypeError):",
      "        str(sec)",
      "    with pytest.raises(TypeError):",
      "        to_wire(sec)",
      "    try:",
      "        from pydantic import TypeAdapter, ValidationError",
      "",
      "        adapter: Any = TypeAdapter(Secret[str])",
      "        with pytest.raises(ValidationError):",
      '            adapter.validate_python("not-a-secret")',
      "    except ImportError:",
      "        pass",
      "",
    );
  }

  for (const m of stateful) {
    const modIdent = pyIdent(m.name);
    const sealedTypes = typeWalks([...m.ir.typedefs], m.ir.name, "", true);
    const hasSecretInState = m.stateType !== undefined && containsSecretType(sealedTypes, m.stateType);
    const hasSecretInEvents = m.transitions.some((t) =>
      t.params.some((p) => p.name !== SENDER && containsSecretType(sealedTypes, p.type)),
    );
    const hasSender = Boolean(m.sender);
    const hasOutput = Boolean(m.output);
    const hasOpaques = m.opaques.length > 0;

    bodyLines.push(
      "",
      `def test_${modIdent}_initial_and_malformed_wire() -> None:`,
      `    mod = _load_mod(${pyStr(modIdent)})`,
      ...(!hasOpaques ? ["    assert mod.inv(mod.initial)"] : []),
      '    assert mod.parse_event({"type": "__vibestack_unknown_event"}) is None',
      "    assert mod.parse_event(123) is None",
      "    assert mod.parse_state(123) is None",
    );
    if (!hasSecretInState && !hasOpaques) {
      bodyLines.push(
        "    encoded: object = json.loads(json.dumps(mod.encode_state(mod.initial)))",
        "    assert mod.parse_state(encoded) == mod.initial",
        "    if isinstance(encoded, dict):",
        '        enc_dict = cast("dict[str, object]", encoded)',
        '        bad_extra: dict[str, object] = {**enc_dict, "__vibestack_unknown_field": True}',
        "        assert mod.parse_state(bad_extra) is None",
        "        for k, v in enc_dict.items():",
        "            if type(v) is int:",
        "                assert mod.parse_state({**enc_dict, k: True}) is None",
        "                assert mod.parse_state({**enc_dict, k: 2**53}) is None",
        "                assert mod.parse_state({**enc_dict, k: -(2**53)}) is None",
        "                break",
        "    if mod.STATE_ADAPTER is not None:",
        "        assert mod.STATE_ADAPTER.validate_python(mod.initial) == mod.initial",
        "        assert mod.STATE_ADAPTER.validate_python(encoded) == mod.initial",
      );
    }
    bodyLines.push("");

    if (hasOpaques && hasSecretInEvents) continue;
    bodyLines.push(`_mod_${modIdent} = _load_mod(${pyStr(modIdent)})`);
    bodyLines.push(`_strat_${modIdent} = _load_mod(${pyStr(`${modIdent}_strategies`)})`);
    bodyLines.push("");
    if (!hasSecretInEvents) {
      bodyLines.push(
        settings,
        `@given(_strat_${modIdent}.st_event())`,
        `def test_${modIdent}_prop_event_roundtrip(ev: Any) -> None:`,
        `    wire = json.loads(json.dumps(_mod_${modIdent}.encode_event(ev)))`,
        `    assert _mod_${modIdent}.parse_event(wire) == ev`,
        "",
      );
    }
    if (hasOpaques) continue;
    const stepStrat = hasSender
      ? `st.lists(st.tuples(_strat_${modIdent}.st_event(), _strat_${modIdent}.st_sender()), max_size=8)`
      : `st.lists(_strat_${modIdent}.st_event(), max_size=8)`;
    const loopItem = hasSender ? "ev, by" : "ev";
    const callArgs = hasSender ? "state, ev, by" : "state, ev";
    const stepInvCall = hasOutput
      ? `_mod_${modIdent}.step_inv(prev, next_state, via=ev.type, out=nxt.out)`
      : `_mod_${modIdent}.step_inv(prev, next_state, via=ev.type)`;
    bodyLines.push(
      settings,
      `@given(${stepStrat})`,
      `def test_${modIdent}_prop_invariants_and_refusal_idempotence(steps: list[Any]) -> None:`,
      `    state = _mod_${modIdent}.initial`,
      `    assert _mod_${modIdent}.inv(state)`,
      `    for ${loopItem} in steps:`,
      `        if _mod_${modIdent}.enabled(${callArgs}):`,
      "            prev = state",
      `            nxt = _mod_${modIdent}.step(${callArgs})`,
      `            next_state = ${hasOutput ? "nxt.state" : "nxt"}`,
      `            assert _mod_${modIdent}.inv(next_state)`,
      `            assert ${stepInvCall}`,
      ...(!hasSecretInState
        ? [
            `            wire = json.loads(json.dumps(_mod_${modIdent}.encode_state(next_state)))`,
            `            assert _mod_${modIdent}.parse_state(wire) == next_state`,
          ]
        : []),
      "            state = next_state",
      "        else:",
      `            unchanged = _mod_${modIdent}.step(${callArgs})`,
      `            assert ${hasOutput ? "unchanged.state" : "unchanged"} == state`,
      ...(hasOutput ? ["            assert unchanged.out == ()"] : []),
      "",
    );
  }

  const bodyText = bodyLines.join("\n");
  const lines: string[] = [
    "# GENERATED property tests by vibestack. Do not edit.",
    "from __future__ import annotations",
    "",
  ];
  if (bodyText.includes("_load_mod(")) lines.push("import importlib");
  if (bodyText.includes("json.")) lines.push("import json");
  if (bodyText.includes("_MAX_EXAMPLES")) lines.push("import os");
  const propTyping: string[] = [];
  if (/\bAny\b/.test(bodyText) || bodyText.includes("_load_mod(")) propTyping.push("Any");
  if (bodyText.includes("cast(")) propTyping.push("cast");
  if (propTyping.length) lines.push(`from typing import ${propTyping.join(", ")}`);
  if (bodyText.includes("pytest.")) lines.push("", "import pytest");
  if (bodyText.includes("Secret(") || bodyText.includes("to_wire(")) {
    lines.push("", "from ._machine import Secret, to_wire");
  }
  if (bodyText.includes("_MAX_EXAMPLES")) {
    lines.push(
      "",
      '_MAX_EXAMPLES = 100 if os.environ.get("VIBESTACK_NIGHTLY") == "1" else 25',
      "",
      "try:",
      "    from hypothesis import HealthCheck, given, settings",
      ...(bodyText.includes("st.lists(") ? ["    from hypothesis import strategies as st"] : []),
      "except ImportError as _exc:",
      "    raise ImportError(",
      '        "hypothesis is required to run generated property tests; "',
      '        "install it (`uv add --dev hypothesis`) or set `faces.hypothesis = false` in vibestack.json"',
      "    ) from _exc",
    );
  }
  if (bodyText.includes("_load_mod(")) {
    lines.push(
      "",
      "",
      "def _load_mod(name: str) -> Any:",
      '    pkg = __package__ or "gen"',
      '    return importlib.import_module(f"{pkg}.{name}")',
    );
  }
  lines.push(...bodyLines);
  return lines.join("\n");
}

export function pythonInit(moduleNames: readonly string[], extras: readonly string[] = []): string {
  const imports = [...new Set(["_conformance", "_machine", ...moduleNames.map((m) => pyIdent(m)), ...extras.map((m) => pyIdent(m))])].sort();
  return [
    "# GENERATED by vibestack. Do not edit.",
    "from __future__ import annotations",
    "",
    "import importlib",
    "from typing import TYPE_CHECKING, Any",
    "",
    "if TYPE_CHECKING:",
    ...imports.map((m) => `    from . import ${m}`),
    "",
    `__all__ = [${imports.map(pyStr).join(", ")}]`,
    "_EXPORTS = frozenset(__all__)",
    "",
    "",
    "def __getattr__(name: str) -> Any:",
    "    if name in _EXPORTS:",
    '        mod = importlib.import_module(f".{name}", __name__)',
    "        globals()[name] = mod",
    "        return mod",
    '    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")',
    "",
  ].join("\n");
}

export function emitPythonOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  const specsByName = new Map(ctx.specs.map((s) => [s.name, s]));
  const modelsToEmit = ctx.needed
    .map((name) => ({ name, spec: specsByName.get(name), model: ctx.models.get(name) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind));

  if (!modelsToEmit.length) return { files };

  const moduleNames = modelsToEmit.map((item) => item.name);
  const models = modelsToEmit.map((item) => item.model);
  const emitHypothesis = ctx.owner.faces.hypothesis !== false;
  const emulateEntries = readPyEmulateManifest(ctx.root);
  const initExtras: string[] = [];

  if (emulateEntries !== undefined) {
    initExtras.push("_emulate");
  }

  const emittedModules: EmittedFile[] = [];
  for (const { name, model } of modelsToEmit) {
    const modIdent = pyIdent(name);
    emittedModules.push({ path: `${modIdent}.py`, content: pythonModule(model.ir) });
    if (name !== "num" && model.stateType !== undefined) {
      initExtras.push(`${modIdent}_machine`, `${modIdent}_conformance`);
      emittedModules.push({ path: `${modIdent}_machine.py`, content: pythonMachineWrapper(model) });
      emittedModules.push({ path: `${modIdent}_conformance.py`, content: pythonModelConformance(model) });
    }
    const instances = collectPyKindInstances(ctx, name, model);
    if (instances.length > 0) {
      initExtras.push(`${modIdent}_kinds`);
      emittedModules.push({ path: `${modIdent}_kinds.py`, content: pythonKindsModule(model, instances) });
    }
    if (emitHypothesis) {
      emittedModules.push({ path: `${modIdent}_strategies.py`, content: pythonStrategies(model.ir) });
    }
  }

  files.push({ path: "__init__.py", content: pythonInit(moduleNames, initExtras) });
  files.push({ path: "_machine.py", content: pythonMachineRuntime() });
  files.push({ path: "_conformance.py", content: PY_CONFORMANCE_RUNTIME });
  if (emulateEntries !== undefined) {
    files.push({ path: "_emulate.py", content: pythonEmulateModule(emulateEntries) });
  }
  files.push(...emittedModules);
  files.push({ path: "_vibestack.semgrep.yml", content: pythonSemgrepRules(models) });
  files.push({ path: "test_replay.py", content: pythonReplayTest(models) });
  if (emitHypothesis) {
    files.push({ path: "test_properties.py", content: pythonPropertiesTest(models) });
  }

  return { files };
}
