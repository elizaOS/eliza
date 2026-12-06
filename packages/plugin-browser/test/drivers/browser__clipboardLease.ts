// spec/browser/clipboardLease.md, "Story: A copied credential is erased by the command that wrote it"
import { Effect } from "effect";
import type { Driver, Options } from "../../gen/browser__clipboardLease.conformance.ts";
import type { ClipboardLease } from "../../gen/browser__clipboardLease.ts";
import { makeClipboardLease, type ClipboardLeaseHandle } from "../../src/clipboard-lease.vibe";

const leases = new Map<string, ClipboardLeaseHandle>();

const leaseFor = (key: string): ClipboardLeaseHandle => {
  const existing = leases.get(key);
  if (existing !== undefined) return existing;
  const created = Effect.runSync(makeClipboardLease([]));
  leases.set(key, created);
  return created;
};

export const driver: Driver<ClipboardLease> = {
  reset: () => {
    leases.clear();
  },
  dispatch: (key, event) =>
    Effect.runSync(leaseFor(key).step(event)) === undefined ? "refused" : "accepted",
  receive: (key, raw) =>
    Effect.runSync(leaseFor(key).receive(raw)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(leaseFor(key).state()),
};

export const options: Options<ClipboardLease> = { keys: ["lease-a", "lease-b"] };
