import { assert, describe, it } from "@effect/vitest";
import {
  normalizeWorkspaceDeltaReceiptOrThrow,
  readWorkspaceDeltaReceiptOrThrow,
  WORKSPACE_DELTA_RECEIPT_DATA_KEY,
} from "../src/types/workspace-delta.vibe";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const NOW_ISO = "2026-12-21T08:00:00.000Z";

function makeValidReceipt() {
  return {
    version: 1,
    kind: "workspace_delta",
    scope: {
      kind: "git_worktree",
      root: "/tmp/repo",
      rootId: HASH_A,
      executionDomainId: HASH_B,
      coverage: "tracked_and_untracked_nonignored",
    },
    outcome: "changed",
    beforeFingerprint: HASH_A,
    afterFingerprint: HASH_B,
    observedAt: NOW_ISO,
  };
}

describe("workspace-delta receipt hardening", () => {
  it("rejects control characters, ANSI escapes, and Unicode line separators in scope.root and operation.handle", () => {
    const withEsc = makeValidReceipt();
    withEsc.scope.root = "/tmp/repo\x1b[31m";
    assert.throws(() => normalizeWorkspaceDeltaReceiptOrThrow(withEsc), TypeError);

    const withU2028 = makeValidReceipt();
    withU2028.scope.root = "/tmp/repo\u2028injected";
    assert.throws(() => normalizeWorkspaceDeltaReceiptOrThrow(withU2028), TypeError);

    const withHandleCtrl = {
      ...makeValidReceipt(),
      operation: { kind: "background_shell", handle: "job\t1", status: "exited" },
    };
    assert.throws(() => normalizeWorkspaceDeltaReceiptOrThrow(withHandleCtrl), TypeError);
  });

  it("rejects getter-backed / TOCTOU receipt properties and non-plain object instances", () => {
    let reads = 0;
    const spoofed = {
      ...makeValidReceipt(),
      outcome: "indeterminate",
      reasonCode: "POST_SNAPSHOT_FAILED",
      afterFingerprint: undefined,
    } as Record<string, unknown>;
    delete spoofed.afterFingerprint;
    Object.defineProperty(spoofed, "beforeFingerprint", {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? undefined : HASH_A;
      },
    });
    assert.throws(() => normalizeWorkspaceDeltaReceiptOrThrow(spoofed), TypeError);

    const dateReceipt = Object.assign(new Date(), makeValidReceipt());
    assert.throws(() => normalizeWorkspaceDeltaReceiptOrThrow(dateReceipt), TypeError);
  });

  it("readWorkspaceDeltaReceiptOrThrow ignores inherited prototype keys and rejects non-plain data containers", () => {
    const protoHolder = Object.create({
      [WORKSPACE_DELTA_RECEIPT_DATA_KEY]: makeValidReceipt(),
    }) as Record<string, unknown>;
    assert.strictEqual(readWorkspaceDeltaReceiptOrThrow(protoHolder), undefined);

    assert.throws(
      () => readWorkspaceDeltaReceiptOrThrow("not-a-record" as unknown as Record<string, unknown>),
      TypeError,
    );
    assert.throws(
      () => readWorkspaceDeltaReceiptOrThrow([] as unknown as Record<string, unknown>),
      TypeError,
    );
  });

  it("rejects non-plain operation/scope objects and accepts valid canonical receipts", () => {
    const mapScope = Object.assign(new Map(), makeValidReceipt().scope);
    assert.throws(
      () =>
        normalizeWorkspaceDeltaReceiptOrThrow({
          ...makeValidReceipt(),
          scope: mapScope,
        }),
      TypeError,
    );

    const valid = normalizeWorkspaceDeltaReceiptOrThrow(makeValidReceipt());
    assert.strictEqual(valid.outcome, "changed");
    assert.strictEqual(valid.scope.root, "/tmp/repo");
  });
});
