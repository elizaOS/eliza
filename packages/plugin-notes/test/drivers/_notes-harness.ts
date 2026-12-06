import { Effect } from "effect";

export interface NotesMachineSession<S, E> {
  readonly state: () => Effect.Effect<S>;
  readonly step: (event: E) => Effect.Effect<S | undefined>;
}

export function sessionDriver<S, E>(open: () => Effect.Effect<NotesMachineSession<S, E>>) {
  const active = new Map<string, NotesMachineSession<S, E>>();
  const get = (id: string) => {
    let entry = active.get(id);
    if (entry === undefined) {
      entry = Effect.runSync(open());
      active.set(id, entry);
    }
    return entry;
  };
  return {
    reset: () => active.clear(),
    dispatch: (id: string, event: E): "accepted" | "refused" =>
      Effect.runSync(get(id).step(event)) === undefined ? "refused" : "accepted",
    observe: (id: string): S => Effect.runSync(get(id).state()),
  };
}
