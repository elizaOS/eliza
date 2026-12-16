export type PctPoint = readonly [number, number];
export type PrototypeViewport = "m";
export type ProtoMode = "interact" | "comment";
export type ProtoTheme = "light" | "dark";

export interface PrototypeFile {
  readonly file: string;
  readonly title: string;
  readonly openNotes: number;
  readonly stories?: readonly string[];
}

export interface PrototypeNote {
  readonly id: string;
  readonly file: string;
  readonly xy: PctPoint;
  readonly sel?: string;
  readonly txt?: string;
  readonly at?: PctPoint;
  readonly vp?: PrototypeViewport;
  readonly note: string;
}

export interface PrototypesSnapshot {
  readonly slot: number;
  readonly token: string;
  readonly exists: boolean;
  readonly filesStamp: string;
  readonly notesStamp: string;
  readonly files: readonly PrototypeFile[];
  readonly notes: readonly PrototypeNote[];
  readonly notesError?: string;
}

export type ProtoNoteOp =
  | {
      readonly op: "add";
      readonly file: string;
      readonly xy: PctPoint;
      readonly sel?: string;
      readonly txt?: string;
      readonly at?: PctPoint;
      readonly vp?: PrototypeViewport;
      readonly note: string;
    }
  | { readonly op: "edit"; readonly id: string; readonly note: string }
  | { readonly op: "delete"; readonly id: string };

export interface ProtoNoteMutationResult {
  readonly id?: string;
  readonly snapshot: PrototypesSnapshot;
}

export interface ProtoPin {
  readonly id: string;
  readonly num: number;
  readonly xy: PctPoint;
  readonly sel?: string;
  readonly at?: PctPoint;
  readonly active: boolean;
}

export type ProtoToParentMessage =
  | { readonly type: "vs-proto:ready"; readonly file: string; readonly title: string }
  | {
      readonly type: "vs-proto:pick";
      readonly token: string;
      readonly file: string;
      readonly xy: PctPoint;
      readonly sel?: string;
      readonly txt?: string;
      readonly at?: PctPoint;
    }
  | { readonly type: "vs-proto:selectPin"; readonly token: string; readonly id: string };

export type ParentToProtoMessage =
  | {
      readonly type: "vs-proto:sync";
      readonly token: string;
      readonly mode: ProtoMode;
      readonly pins: readonly ProtoPin[];
      readonly theme: ProtoTheme;
    }
  | {
      readonly type: "vs-proto:focus";
      readonly token: string;
      readonly id: string;
      readonly sel?: string;
      readonly xy: PctPoint;
    };
