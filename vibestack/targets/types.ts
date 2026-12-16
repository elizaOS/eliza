import type { ResolvedOwnerConfig, TargetLang } from "../config.ts";
import type { Roles } from "../gen/classify.ts";
import type { Json, Types } from "../gen/types.ts";
import type { Model, Origin } from "../gen.ts";
import type { Held } from "../kinds.ts";
import type { Spec } from "../parse.ts";
import type { Step } from "../simulate.ts";
import type { TestProfile } from "../testing/profile.ts";
import type { SrcFile } from "../util.ts";
import type { Memory } from "../cache.ts";

export type EmissionMode = "native-core" | "contract-conformance" | "none";

export interface EvaluatedKindInstance {
  readonly name: string;
  readonly kind: string;
  readonly typeName: string;
  readonly value: unknown;
  readonly doc?: string;
}

export interface ModuleIR {
  readonly name: string;
  readonly source: string;
  readonly imports: readonly string[];
  readonly typeOnly: readonly string[];
  readonly links: readonly {
    readonly module: string;
    readonly alias?: string;
    readonly exports: Model["exports"];
  }[];
  readonly localTypedefs: readonly Json[];
  readonly typedefs: readonly Json[];
  readonly vals: readonly Json[];
  readonly funs: readonly Json[];
  readonly consts: readonly Json[];
  readonly roles: Roles;
  readonly types: Types;
  readonly inferred: (id: number) => Json | undefined;
  readonly typeOf: (id: number) => Json;
  readonly sig: (d: Json) => { params: { name: string; type: Json }[]; result: Json };
  readonly origin: (def: string) => Origin | undefined;
  readonly variants: ReadonlySet<string>;
  readonly localNames: ReadonlySet<string>;
  readonly cameFrom: ReadonlyMap<string, string>;
  readonly simulatorOnly: ReadonlySet<string>;
  readonly evaluatedInstances?: readonly EvaluatedKindInstance[];
}

export interface EmittedFile {
  readonly path: string;
  readonly content: string;
  readonly ownerRoot?: boolean;
}

export interface EmitContext {
  readonly root: string;
  readonly ownerDir: string;
  readonly namespace: string;
  readonly owner: ResolvedOwnerConfig;
  readonly specs: readonly Spec[];
  readonly models: ReadonlyMap<string, Model>;
  readonly needed: readonly string[];
  readonly held?: ReadonlyMap<string, Held>;
}

export interface EmitResult {
  readonly files: readonly EmittedFile[];
  readonly warnings?: readonly string[];
}

export interface ReplayRequest {
  readonly frozen?: boolean;
  readonly root: string;
  readonly ownerDir: string;
  readonly owner: ResolvedOwnerConfig;
  readonly spec: Spec;
  readonly model: Model;
  readonly traces: readonly Step[][];
  readonly wireRoundtrip?: boolean;
  readonly memory: Memory;
}

export interface StageOutcome {
  readonly ok: boolean;
  readonly summary: string;
  readonly detail?: string;
  readonly where?: string;
  readonly cacheable?: boolean;
  readonly extraFiles?: readonly string[];
}

export interface TypecheckRequest {
  readonly root: string;
  readonly ownerDir: string;
  readonly dirPrefix: string;
  readonly owner: ResolvedOwnerConfig;
  readonly frozen?: boolean;
  readonly memory: Memory;
}

export interface TestRequest {
  readonly root: string;
  readonly ownerDir: string;
  readonly dirPrefix: string;
  readonly owner: ResolvedOwnerConfig;
  readonly specs: readonly Spec[];
  readonly mode: TestProfile;
  readonly fresh: boolean;
  readonly frozen?: boolean;
  readonly maxWorkers?: number;
  readonly memory: Memory;
}

export interface VerifyRequest {
  readonly frozen?: boolean;
  readonly srcFiles?: readonly SrcFile[];
  readonly root: string;
  readonly ownerDir: string;
  readonly dirPrefix: string;
  readonly owner: ResolvedOwnerConfig;
  readonly specs: readonly Spec[];
  readonly models: ReadonlyMap<string, Model>;
  readonly memory: Memory;
}

export interface TargetFingerprint {
  readonly id: TargetLang;
  readonly version: string;
  readonly extra?: Record<string, string>;
}

export interface TargetBackend {
  readonly id: TargetLang;
  readonly label: string;
  readonly mode: EmissionMode;
  readonly extensions: readonly string[];
  readonly manifestFiles: readonly string[];
  readonly lockFiles: readonly string[];
  readonly ignoreDirs: readonly string[];
  emitOwner(ctx: EmitContext): EmitResult | Promise<EmitResult>;
  replay?(req: ReplayRequest): Promise<StageOutcome>;
  typecheck(req: TypecheckRequest): Promise<StageOutcome | undefined>;
  runTests?(req: TestRequest): Promise<StageOutcome | undefined>;
  verify?(req: VerifyRequest): Promise<StageOutcome | undefined>;
  fingerprint(ownerDir: string, root?: string): Promise<TargetFingerprint>;
  fastStamps?(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][];
  exploreFingerprint?(ownerDir: string, mode: TestProfile): string | undefined;
  inputFingerprint?(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined;
  isTestFile?(relPosixPath: string): boolean;
}
