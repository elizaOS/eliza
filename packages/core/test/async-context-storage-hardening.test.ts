import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  type AsyncContextStorage,
  createAsyncContextStorage,
  registerAsyncContextStorageFactory,
} from "../src/utils/async-context-storage.vibe";

class TaggedStorage<T> implements AsyncContextStorage<T> {
  readonly label: string;
  private current: T | undefined;
  constructor(label: string) {
    this.label = label;
  }
  getStore(): T | undefined {
    return this.current;
  }
  run<R>(store: T, fn: () => R): R {
    const prev = this.current;
    this.current = store;
    try {
      return fn();
    } finally {
      this.current = prev;
    }
  }
}

it.live("createAsyncContextStorage does not commit generation when replacement factory throws", () =>
  Effect.promise(async () => {
    let createdNew = 0;
    const initialFactory = <T>() => new TaggedStorage<T>("initial");
    registerAsyncContextStorageFactory(initialFactory);
    const storage = createAsyncContextStorage<string>();
    assert.strictEqual(storage.getStore(), undefined);

    let shouldThrow = false;
    class ReplacementStorage<T> extends TaggedStorage<T> {}
    const flakyFactory = <T>(): AsyncContextStorage<T> => {
      if (shouldThrow) {
        throw new Error("transient init failure");
      }
      createdNew += 1;
      return new ReplacementStorage<T>("replacement");
    };

    try {
      registerAsyncContextStorageFactory(flakyFactory);
      const createdAfterRegister = createdNew;
      shouldThrow = true;
      let firstThrew = false;
      try {
        storage.getStore();
      } catch (err) {
        firstThrew = err instanceof Error && err.message === "transient init failure";
      }
      assert.isTrue(firstThrew);

      // Because made was not committed when activeFactory threw, the next access must retry activeFactory.
      shouldThrow = false;
      assert.strictEqual(storage.getStore(), undefined);
      assert.strictEqual(createdNew, createdAfterRegister + 1);
    } finally {
      registerAsyncContextStorageFactory(initialFactory);
    }
  }));
