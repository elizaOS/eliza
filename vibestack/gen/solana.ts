import { SENDER } from "./classify.ts";
import { emitRustOwner, rustModName, toPascalCase } from "./rust.ts";
import type { Json } from "./types.ts";
import { collectQuintErrorVariants, normalizeName } from "../targets/solana-idl.ts";
import type { EmitContext, EmitResult, EmittedFile, ModuleIR } from "../targets/types.ts";

export interface SolanaSpecMeta {
  readonly module: string;
  readonly source: string;
  readonly instructions: readonly {
    readonly name: string;
    readonly normalizedName: string;
    readonly hasSigner: boolean;
    readonly guard?: string;
    readonly params: readonly { readonly name: string; readonly kind: string }[];
  }[];
  readonly accounts: readonly {
    readonly name: string;
    readonly fields: readonly { readonly name: string; readonly kind: string }[];
  }[];
  readonly errors: readonly string[];
  readonly invariants: readonly { readonly name: string; readonly citation: string }[];
}

function describeQuintMetaType(ir: ModuleIR, t: Json): string {
  if (!t || typeof t !== "object") return "unknown";
  if (t.kind === "const") {
    const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
    const base = def?.base ?? String(t.name).split("::").pop() ?? String(t.name);
    return base;
  }
  const nk = ir.types.numericKind(t);
  if (nk) return nk;
  const resolved = ir.types.resolve(t);
  if (resolved.kind === "list") return `List[${describeQuintMetaType(ir, resolved.elem)}]`;
  if (resolved.kind === "set") return `Set[${describeQuintMetaType(ir, resolved.elem)}]`;
  if (resolved.kind === "fun") return `Map[${describeQuintMetaType(ir, resolved.arg)}, ${describeQuintMetaType(ir, resolved.res)}]`;
  return String(resolved.kind ?? "unknown");
}

export function buildSolanaSpecMeta(ir: ModuleIR): SolanaSpecMeta {
  const instructions = ir.roles.transitions.map((t) => ({
    name: t.name,
    normalizedName: normalizeName(t.name),
    hasSigner: t.params.some((p) => p.name === SENDER),
    ...(t.guard ? { guard: t.guard } : {}),
    params: t.params
      .filter((p) => p.name !== SENDER)
      .map((p) => ({ name: p.name, kind: describeQuintMetaType(ir, p.type) })),
  }));

  const accounts: { name: string; fields: { name: string; kind: string }[] }[] = [];
  if (ir.roles.stateType) {
    const stateDecl = ir.roles.stateType.kind === "const"
      ? ir.types.typedef(ir.roles.stateType.name)
      : ir.types.named(ir.roles.stateType, "rec");
    const resolvedState = stateDecl ? ir.types.resolve(stateDecl.type) : ir.types.resolve(ir.roles.stateType);
    if (resolvedState.kind === "rec") {
      for (const f of ir.types.fields(resolvedState)) {
        const fRes = ir.types.resolve(f.fieldType);
        if (fRes.kind === "fun") {
          const valDecl = fRes.res.kind === "const"
            ? ir.types.typedef(fRes.res.name)
            : ir.types.named(fRes.res, "rec");
          const valRes = valDecl ? ir.types.resolve(valDecl.type) : ir.types.resolve(fRes.res);
          if (valRes.kind === "rec") {
            accounts.push({
              name: valDecl?.base ?? valDecl?.name ?? f.fieldName,
              fields: ir.types.fields(valRes).map((af) => ({ name: af.fieldName, kind: describeQuintMetaType(ir, af.fieldType) })),
            });
          }
        }
      }
      if (!accounts.length) {
        accounts.push({
          name: ir.name,
          fields: ir.types.fields(resolvedState).map((sf) => ({ name: sf.fieldName, kind: describeQuintMetaType(ir, sf.fieldType) })),
        });
      }
    }
  }

  const errors: string[] = [
    ...ir.roles.transitions.flatMap((t) => (t.guard ? [t.guard] : [])),
    ...collectQuintErrorVariants(ir).map((e) => e.variant),
  ];

  const invariants = ir.roles.always.map((rule) => {
    const orig = ir.origin(rule);
    return {
      name: rule,
      citation: orig ? `${ir.source}, "${orig.rule}"` : `${ir.source}, "${rule}"`,
    };
  });

  return {
    module: ir.name,
    source: ir.source,
    instructions,
    accounts,
    errors: [...new Set(errors)],
    invariants,
  };
}

function stripOptionalServerDeps(cargoToml: string): string {
  let inFeatures = false;
  return cargoToml
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("[")) inFeatures = trimmed === "[features]";
      if (inFeatures && /^(?:tokio|axum)\s*=/.test(trimmed)) {
        const key = trimmed.split("=")[0]!.trim();
        return `${key} = []`;
      }
      if (!inFeatures && /^(?:tokio|axum|uniffi)\s*=/.test(trimmed)) {
        return undefined;
      }
      return line;
    })
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

export function trailingLineWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu, "").trim().length > 0;
}

export function rewriteSolanaLibRs(libRs: string, specModNames: readonly string[]): string {
  const rawLines = libRs.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    const nextTrimmed = (rawLines[i + 1] ?? "").trim();
    if (trimmed === '#[cfg(feature = "std")]' && /^pub mod (?:_emulate|[A-Za-z0-9_#]+_machine);$/.test(nextTrimmed)) {
      i++;
      continue;
    }
    if (/^pub mod (?:_emulate|[A-Za-z0-9_#]+_(?:machine|kinds));$/.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  const specLines = specModNames.map((m) => `pub mod ${rustModName(m).replace(/^r#/, "")}_spec;`);
  while (kept.length && !trailingLineWritten(kept[kept.length - 1]!)) kept.pop();
  return [...kept, ...specLines, ""].join("\n");
}

function qualifyModType(rawType: string, modPath: string): string {
  const trimmed = rawType.trim();
  const refPrefix = trimmed.startsWith("&") ? "&" : "";
  const inner = refPrefix ? trimmed.slice(1).trim() : trimmed;
  const primitiveOrStd = /^(?:bool|i8|i16|i32|i64|i128|isize|u8|u16|u32|u64|u128|usize|str|alloc::|core::|ruint::|crate::)/.test(inner);
  if (primitiveOrStd) return trimmed;
  return `${refPrefix}${modPath}::${inner}`;
}

export function emitSolanaSpecWrapper(ir: ModuleIR, modIdent: string, emittedModRs: string): string {
  const modPath = `crate::${rustModName(modIdent)}`;
  const initialMatch = /pub fn initial\(\)\s*->\s*([^{]+)\{/.exec(emittedModRs);
  const stateType = initialMatch ? qualifyModType(initialMatch[1]!, modPath) : undefined;
  const enabledMatch = /pub fn enabled\([^)]*,\s*by:\s*([^),]+)\)/.exec(emittedModRs);
  const senderParamType = enabledMatch ? qualifyModType(enabledMatch[1]!, modPath) : undefined;

  const errorVariants: { readonly name: string; readonly code: number; readonly msg: string }[] = [];
  const seenErrs = new Set<string>();
  let nextCode = 6000;
  const pushError = (rawName: string, msg: string) => {
    const pascal = toPascalCase(rawName);
    if (seenErrs.has(pascal) || pascal === "Rejected") return;
    seenErrs.add(pascal);
    errorVariants.push({ name: pascal, code: nextCode++, msg });
  };

  for (const t of ir.roles.transitions) {
    if (t.guard) pushError(t.guard, `${t.name} refused by guard ${t.guard}`);
  }
  for (const { variant } of collectQuintErrorVariants(ir)) {
    pushError(variant, `${variant} error`);
  }
  errorVariants.push({ name: "Rejected", code: 6999, msg: "transition rejected" });

  const lines: string[] = [
    `// GENERATED from ${ir.source}; do not edit.`,
    "#![allow(dead_code, unused_imports)]",
    "",
    "pub use crate::_machine::CoreError;",
  ];

  if (stateType) {
    lines.push(
      `pub use ${modPath}::{Event, enabled, initial, inv, step, step_inv};`,
      `pub type SpecState = ${stateType};`,
    );
  }

  lines.push(
    "",
    "#[repr(u32)]",
    "#[derive(Debug, Clone, Copy, PartialEq, Eq)]",
    "pub enum SpecError {",
    ...errorVariants.map((e) => `    ${e.name} = ${e.code},`),
    "}",
    "",
    "impl SpecError {",
    "    pub const fn code(self) -> u32 {",
    "        self as u32",
    "    }",
    "",
    "    pub const fn message(self) -> &'static str {",
    "        match self {",
    ...errorVariants.map((e) => `            Self::${e.name} => ${JSON.stringify(e.msg)},`),
    "        }",
    "    }",
    "}",
  );

  if (stateType && ir.roles.opaques.length === 0) {
    const byDecl = senderParamType ? `, by: ${senderParamType}` : "";
    const byPass = senderParamType ? ", by" : "";
    const nextStateExpr = ir.roles.output ? "next.state" : "next";
    const errArms = ir.roles.transitions.map((t) => {
      const vName = toPascalCase(t.name);
      const carried = t.params.filter((p) => p.name !== SENDER);
      const pat = carried.length ? `Event::${vName} { .. }` : `Event::${vName}`;
      const errVar = t.guard && seenErrs.has(toPascalCase(t.guard)) ? toPascalCase(t.guard) : "Rejected";
      return `                ${pat} => SpecError::${errVar},`;
    });

    lines.push(
      "",
      "pub trait SpecProgram {",
      "    type Error;",
      "    fn state(&self) -> SpecState;",
      `    fn apply(&mut self, event: &Event${byDecl}) -> core::result::Result<(), Self::Error>;`,
      "",
      "    fn check_invariants(&self) -> bool {",
      "        inv(&self.state())",
      "    }",
      "",
      "    fn check_transition(&self, before: &SpecState) -> bool {",
      "        inv(&self.state()) && step_inv(before, &self.state())",
      "    }",
      "}",
      "",
      "#[derive(Debug, Clone, PartialEq, Eq)]",
      "pub struct ReferenceSpecProgram {",
      "    state: SpecState,",
      "}",
      "",
      "impl ReferenceSpecProgram {",
      "    pub fn new() -> Self {",
      "        Self { state: initial() }",
      "    }",
      "}",
      "",
      "impl Default for ReferenceSpecProgram {",
      "    fn default() -> Self {",
      "        Self::new()",
      "    }",
      "}",
      "",
      "impl SpecProgram for ReferenceSpecProgram {",
      "    type Error = SpecError;",
      "",
      "    fn state(&self) -> SpecState {",
      "        self.state.clone()",
      "    }",
      "",
      `    fn apply(&mut self, event: &Event${byDecl}) -> core::result::Result<(), Self::Error> {`,
      `        if !enabled(&self.state, event${byPass}) {`,
      ...(errArms.length
        ? [
            "            return core::result::Result::Err(match event {",
            ...errArms,
            "            });",
          ]
        : ["            return core::result::Result::Err(SpecError::Rejected);"]),
      "        }",
      `        let next = step(&self.state, event${byPass});`,
      `        self.state = ${nextStateExpr};`,
      "        core::result::Result::Ok(())",
      "    }",
      "}",
    );
  }

  lines.push("");
  return lines.join("\n");
}

export function emitSolanaOwner(ctx: EmitContext): EmitResult {
  const emitProptest = ctx.owner.faces.proptest !== false;
  const rustOut = emitRustOwner({
    ...ctx,
    owner: {
      ...ctx.owner,
      faces: {
        ...ctx.owner.faces,
        uniffi: false,
        proptest: emitProptest,
      },
    },
  });

  const specsByName = new Map(ctx.specs.map((s) => [s.name, s]));
  const modelsToEmit = ctx.needed
    .map((name) => ({ name, spec: specsByName.get(name), model: ctx.models.get(name) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind && item.name !== "num"));

  const modSources = new Map<string, string>();
  const files: EmittedFile[] = [];

  for (const f of rustOut.files) {
    if (f.path === "Cargo.toml") {
      files.push({ path: f.path, content: stripOptionalServerDeps(f.content) });
      continue;
    }
    if (f.path === "src/lib.rs") {
      files.push({
        path: f.path,
        content: rewriteSolanaLibRs(f.content, modelsToEmit.map((m) => m.name)),
      });
      continue;
    }
    if (f.path === "src/_emulate.rs" || /^src\/.+_(?:machine|kinds)\.rs$/.test(f.path)) {
      continue;
    }
    if (f.path === "tests/replay.rs") {
      files.push({ path: "tests/solana_replay.rs", content: f.content });
      continue;
    }
    if (f.path === "tests/properties.rs") {
      files.push({ path: "tests/solana_properties.rs", content: f.content });
      continue;
    }
    if (/^src\/[^/]+\.rs$/.test(f.path)) {
      modSources.set(f.path, f.content);
    }
    files.push(f);
  }

  for (const { name, model } of modelsToEmit) {
    const cleanMod = rustModName(name).replace(/^r#/, "");
    const modRs = modSources.get(`src/${cleanMod}.rs`) ?? "";
    files.push({
      path: `src/${cleanMod}_spec.rs`,
      content: emitSolanaSpecWrapper(model.ir, name, modRs),
    });
    files.push({
      path: `${name}_spec_meta.json`,
      content: `${JSON.stringify(buildSolanaSpecMeta(model.ir), null, 2)}\n`,
    });
  }

  return { files };
}
