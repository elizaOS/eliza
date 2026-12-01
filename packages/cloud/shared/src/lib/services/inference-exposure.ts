import type { RuntimeDurableObjectNamespace } from "../../types/cloud-worker-env";
import { ApiError } from "../api/cloud-worker-errors";
import { inferenceStorePrefix } from "../cache/readonly-inference-store";
import { getCloudBinding } from "../runtime/cloud-bindings";
import { afterInferenceBody } from "../utils/settle-off-response-path";

import { exposureDayMs, exposureOwnerPrefix, exposureRoute } from "./inference-policy-contract";

type Lifetime = { waitUntil(work: Promise<unknown>): void };
export type ProviderExposure = {
  provider: string;
  router?: import("./ai-pricing/providers/openrouter").RouterTextTerms;
  uniqueSettlement: boolean;
  rateClass?: "standard" | "completions";
  actualProviderUsd?: () => number | undefined;
} & ({ maximumUsd: number; operation?: never } | { operation: string; maximumUsd?: never });
export interface InferenceExposureDemand {
  owner: string;
  payer: string;
  provider: string;
  maximumMicros?: number;
  operation?: string;
  payerAvailableMicros: number;
  rateClass: string;
  accountRpm: number;
  credential: string;
  credentialRpm?: number;
  validUntil: number;
}
interface Assigned {
  stage: string;
  day: number;
  permit: string;
  endsAt: number;
  maximumMicros: number;
}
const permits = new Map<string, Assigned>();
const allocating = new Set<string>();
const maxLocalPermits = 512;
async function send(day: number, body: object) {
  const namespace = getCloudBinding<RuntimeDurableObjectNamespace>("PUBLIC_INFERENCE_EXPOSURES");
  if (!namespace) throw Error("Public inference capacity owner is unavailable");
  return namespace.getByName(exposureOwnerPrefix + day).fetch(
    new Request("https://inference-admission.internal" + exposureRoute, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
type FinalCost =
  | { kind: "unknown" }
  | { kind: "confirmed"; providerUsd: number; collectedUsd: number; settlementId?: string };
async function closeAssigned(assigned: Assigned, outcome: FinalCost | { kind: "unused" }) {
  const reply = await send(assigned.day, {
    action: "close",
    permit: assigned.permit,
    outcome:
      outcome.kind === "confirmed"
        ? {
            kind: outcome.kind,
            providerMicros: Math.ceil(outcome.providerUsd * 1e6),
            collectedMicros: Math.floor(outcome.collectedUsd * 1e6),
            settlementId: outcome.settlementId,
          }
        : outcome,
  });
  if (!reply.ok) throw Error("Public inference capacity could not be reconciled");
}
function unavailable(): never {
  throw new ApiError(503, "service_unavailable", "Inference capacity is being prepared.", {
    retryable: true,
    retryAfterSeconds: 1,
  });
}
async function allocate(
  demand: InferenceExposureDemand,
  stage: string,
): Promise<Assigned | undefined> {
  const day = Math.floor(Date.now() / exposureDayMs),
    permit = crypto.randomUUID();
  const reply = await send(day, { ...demand, action: "issue", permit });
  if (reply.status !== 201) return;
  const ack: unknown = await reply.json();
  if (
    !ack ||
    typeof ack !== "object" ||
    !("permit" in ack) ||
    ack.permit !== permit ||
    !("endsAt" in ack) ||
    typeof ack.endsAt !== "number" ||
    !Number.isSafeInteger(ack.endsAt) ||
    ack.endsAt > demand.validUntil ||
    !("maximumMicros" in ack) ||
    typeof ack.maximumMicros !== "number" ||
    !Number.isSafeInteger(ack.maximumMicros) ||
    ack.maximumMicros <= 0 ||
    ack.maximumMicros > 1_000_000_000_000 ||
    (demand.maximumMicros !== undefined && ack.maximumMicros !== demand.maximumMicros)
  )
    return;
  const made = { stage, day, permit, endsAt: ack.endsAt, maximumMicros: ack.maximumMicros };
  if (made.endsAt <= Date.now()) {
    await closeAssigned(made, { kind: "unused" });
    return;
  }
  return made;
}

/** Mint paths own the permit in their live session instance. The public data plane only consumes it locally. */
export async function reserveControlExposure(demand: InferenceExposureDemand) {
  const assigned = await allocate(demand, inferenceStorePrefix());
  if (!assigned) return unavailable();
  let active = false;
  let used = false;
  let closed: Promise<void> | undefined;
  return {
    activate() {
      if (closed || Date.now() >= assigned.endsAt) return unavailable();
      active = true;
    },
    start() {
      if (closed || !active) return unavailable();
      used = true;
    },
    finish() {
      return (closed ??= closeAssigned(assigned, { kind: used ? "unknown" : "unused" }));
    },
  };
}

function slot(demand: InferenceExposureDemand, stage: string): string {
  if (
    !demand.operation &&
    (demand.maximumMicros === undefined ||
      !Number.isSafeInteger(demand.maximumMicros) ||
      demand.maximumMicros <= 0 ||
      demand.maximumMicros > 1_000_000_000_000)
  )
    return unavailable();
  return JSON.stringify([
    stage,
    demand.owner,
    demand.payer,
    demand.credential,
    demand.rateClass,
    demand.provider,
    demand.operation ?? null,
  ]);
}

async function prepare(demand: InferenceExposureDemand, stage: string, key: string): Promise<void> {
  if (allocating.has(key) || demand.validUntil <= Date.now()) return;
  const existing = permits.get(key);
  if (existing) {
    if (existing.endsAt > Date.now()) return;
    permits.delete(key);
    await closeAssigned(existing, { kind: "unused" });
  }
  if (permits.size + allocating.size >= maxLocalPermits) {
    for (const [k, item] of permits) {
      if (item.endsAt > Date.now()) continue;
      permits.delete(k);
      if (item.stage === stage) await closeAssigned(item, { kind: "unused" });
    }
    if (permits.size + allocating.size >= maxLocalPermits) return;
  }
  if (allocating.has(key) || permits.has(key)) return;
  allocating.add(key);
  try {
    const made = await allocate(demand, stage);
    if (made) permits.set(key, made);
  } finally {
    allocating.delete(key);
  }
}

/** Called by the account refresh after delivery to populate the originating isolate's ready slot. */
export function prepareInferenceExposure(demand: InferenceExposureDemand): Promise<void> {
  const stage = inferenceStorePrefix();
  return prepare(demand, stage, slot(demand, stage));
}

/** Allocate only after closing the response. An isolate losing its RAM cannot recover and spend the same assigned permit. */
export function takeInferenceExposure(demand: InferenceExposureDemand, lifetime: Lifetime) {
  const stage = inferenceStorePrefix();
  const key = slot(demand, stage);
  const now = Date.now();
  let assigned = permits.get(key);
  if (assigned) {
    permits.delete(key);
    if (assigned.endsAt <= now || assigned.maximumMicros < (demand.maximumMicros ?? 0)) {
      const unused = assigned;
      afterInferenceBody(lifetime, () => closeAssigned(unused, { kind: "unused" }));
      assigned = undefined;
    }
  }
  afterInferenceBody(lifetime, () => prepare(demand, stage, key));
  if (!assigned) return unavailable();
  const token = assigned;
  let started = false;
  let close: Promise<void> | undefined;
  afterInferenceBody(lifetime, () => {
    if (!started) close ??= closeAssigned(token, { kind: "unused" });
    return close ?? Promise.resolve();
  });
  return {
    beforeStart() {
      if (started || Date.now() >= Math.min(token.endsAt, demand.validUntil)) return unavailable();
      started = true;
    },
    /** Only a confirmed collection releases covered cost. Missing outcomes remain charged to the stage's bounded exposure until day rollover. */
    close(outcome: FinalCost) {
      if (
        outcome.kind === "confirmed" &&
        (![outcome.providerUsd, outcome.collectedUsd].every((n) => Number.isFinite(n) && n >= 0) ||
          outcome.providerUsd > token.maximumMicros / 1e6)
      )
        throw Error("Provider outcome exceeds the assigned inference bound");
      return (close ??= closeAssigned(token, started ? outcome : { kind: "unused" }));
    },
  };
}
