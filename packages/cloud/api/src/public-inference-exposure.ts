import {
  exposureDayMs as dayMs,
  exposureOwnerPrefix as exposurePrefix,
  exposureRoute,
} from "@elizaos/cloud-shared/lib/services/inference-policy-contract";
import type { Bindings } from "@elizaos/cloud-shared/types/cloud-worker-env";
import { z } from "zod";

const usdMicros = z.number().int().min(1).max(1_000_000_000_000);
const id = z.string().min(1).max(255);
const limits = z.object({
  globalMicros: usdMicros,
  accountMicros: usdMicros.optional(),
  providers: z.record(z.string(), usdMicros).optional(),
  maximumPerCallMicros: z.record(id, z.record(id, usdMicros)).optional(),
});
const units = z.number().int().positive().max(2_147_483_647);
const voiceSessionLimits = z.object({
  hostedVoice: z.object({
    providerOpens: units,
    pcmBytes: units,
    synthesisWireBytes: units,
    conversationRequests: units,
  }),
});
export function hostedVoiceLimits(policy: string | undefined) {
  try {
    return voiceSessionLimits.parse(JSON.parse(policy ?? "")).hostedVoice;
  } catch {
    return undefined;
  }
}

const issue = z.object({
  action: z.literal("issue"),
  permit: z.uuid(),
  owner: id,
  payer: id,
  provider: id,
  maximumMicros: usdMicros.optional(),
  operation: id.optional(),
  payerAvailableMicros: usdMicros,
  rateClass: id,
  accountRpm: z.number().int().positive(),
  credential: id,
  credentialRpm: z.number().int().positive().optional(),
  validUntil: z.number().int().positive(),
});
const close = z.object({
  action: z.literal("close"),
  permit: z.uuid(),
  outcome: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("unused") }),
    z.object({ kind: z.literal("unknown") }),
    z.object({
      kind: z.literal("confirmed"),
      providerMicros: z.number().int().nonnegative(),
      collectedMicros: z.number().int().nonnegative(),
      settlementId: z.uuid().optional(),
    }),
  ]),
});
const operation = z.discriminatedUnion("action", [issue, close]);
type Permit = { dimensions: string[]; maximum: number; uncovered?: number };

export async function handlePublicInferenceExposure(
  state: DurableObjectState,
  objectName: string,
  request: Request,
  policy: string | undefined,
): Promise<Response> {
  const day = Number(objectName.slice(exposurePrefix.length));
  const now = Date.now();
  if (
    objectName !== exposurePrefix + day ||
    !Number.isSafeInteger(day) ||
    day < 0 ||
    request.method !== "POST"
  )
    return new Response(null, { status: 404 });
  let input: z.infer<typeof operation>;
  try {
    input = operation.parse(await request.json());
  } catch {
    return new Response(null, { status: 400 });
  }
  const rowKey = "permit:" + input.permit;
  if (input.action === "close") {
    return state.storage.transaction(async (tx) => {
      const permit = await tx.get<Permit>(rowKey);
      if (!permit) return new Response(null, { status: 409 });
      const outcome = input.outcome;
      if (
        outcome.kind === "confirmed" &&
        outcome.providerMicros > permit.maximum
      )
        return new Response(null, { status: 409 });
      const receiptKey =
        outcome.kind === "confirmed" &&
        outcome.collectedMicros > 0 &&
        outcome.settlementId
          ? "collection:" + outcome.settlementId
          : undefined;
      const priorOwner = receiptKey && (await tx.get<string>(receiptKey));
      const covered =
        receiptKey &&
        (!priorOwner || priorOwner === input.permit) &&
        outcome.kind === "confirmed"
          ? outcome.collectedMicros
          : 0;
      const uncovered =
        outcome.kind === "unknown"
          ? permit.maximum
          : outcome.kind === "unused"
            ? 0
            : Math.max(0, outcome.providerMicros - covered);
      if (permit.uncovered !== undefined)
        return new Response(null, {
          status: permit.uncovered === uncovered ? 204 : 409,
        });
      if (receiptKey && !priorOwner) await tx.put(receiptKey, input.permit);
      const amounts = await tx.get<number>(permit.dimensions);
      const release = permit.maximum - uncovered;
      for (const key of permit.dimensions) {
        const reserved = amounts.get(key);
        if (reserved === undefined || reserved < permit.maximum)
          throw Error("Invalid exposure balance");
        await tx.put(key, reserved - release);
      }
      await tx.put<Permit>(rowKey, {
        ...permit,
        uncovered: uncovered,
      });
      return new Response(null, { status: 204 });
    });
  }
  let configured: z.infer<typeof limits>;
  try {
    configured = limits.parse(JSON.parse(policy ?? ""));
  } catch {
    return new Response(null, { status: 503 });
  }
  const providerCaps = configured.providers;
  const cap =
    providerCaps === undefined
      ? configured.globalMicros
      : Object.hasOwn(providerCaps, input.provider)
        ? providerCaps[input.provider]
        : undefined;
  const accountCap = configured.accountMicros ?? configured.globalMicros;
  if (!cap) return new Response(null, { status: 503 });
  if (Boolean(input.maximumMicros) === Boolean(input.operation))
    return new Response(null, { status: 400 });
  const operations = configured.maximumPerCallMicros;
  const providerOperations =
    operations && Object.hasOwn(operations, input.provider)
      ? operations[input.provider]
      : undefined;
  const maximum =
    input.maximumMicros ??
    (input.operation &&
    providerOperations &&
    Object.hasOwn(providerOperations, input.operation)
      ? providerOperations[input.operation]
      : undefined);
  if (!maximum) return new Response(null, { status: 503 });
  const minute = Math.floor(now / 60_000);
  const endsAt = Math.min(input.validUntil, (day + 1) * dayMs);
  if (
    Math.floor(now / dayMs) !== day ||
    endsAt <= now ||
    input.validUntil > now + 60_000
  )
    return new Response(null, { status: 409 });
  const dimension = (kind: string, value: string) =>
    JSON.stringify([kind, value]);
  const exposure = [
    ["platform", configured.globalMicros],
    [dimension("provider", input.provider), cap],
    [dimension("organization", input.owner), accountCap],
    [
      dimension("payer", input.payer),
      Math.min(accountCap, input.payerAvailableMicros),
    ],
  ] as const;
  const rate: Array<readonly [string, number]> = [];
  for (
    let window = minute;
    window <= Math.floor((endsAt - 1) / 60_000);
    window++
  ) {
    rate.push([
      JSON.stringify(["rpm", window, input.owner, input.rateClass]),
      input.accountRpm,
    ]);
    if (input.credentialRpm)
      rate.push([
        JSON.stringify(["key-rpm", window, input.credential]),
        input.credentialRpm,
      ]);
  }
  return state.storage.transaction(async (tx) => {
    if (await tx.get(rowKey)) return new Response(null, { status: 409 });
    const dimensions = exposure.map(([key]) => key);
    const amounts = await tx.get<number>([
      ...dimensions,
      ...rate.map(([key]) => key),
    ]);
    for (const [key, limit] of exposure)
      if ((amounts.get(key) ?? 0) + maximum > limit)
        return new Response(null, { status: 429 });
    for (const [key, maximum] of rate)
      if ((amounts.get(key) ?? 0) >= maximum)
        return new Response(null, { status: 429 });
    for (const key of dimensions)
      await tx.put(key, (amounts.get(key) ?? 0) + maximum);
    for (const [key] of rate) await tx.put(key, (amounts.get(key) ?? 0) + 1);
    await tx.put<Permit>(rowKey, { dimensions, maximum: maximum });
    await tx.setAlarm((day + 2) * dayMs);
    return Response.json(
      { permit: input.permit, endsAt, maximumMicros: maximum },
      { status: 201 },
    );
  });
}

/** The isolated staging API owns one UTC-day pool independently of its external admission Worker. */
export class PublicInferenceExposure {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Pick<Bindings, "PUBLIC_INFERENCE_EXPOSURE_LIMITS">,
  ) {}

  fetch(request: Request): Promise<Response> | Response {
    const name = this.state.id.name;
    if (!name || new URL(request.url).pathname !== exposureRoute)
      return new Response(null, { status: 404 });
    return handlePublicInferenceExposure(
      this.state,
      name,
      request,
      this.env.PUBLIC_INFERENCE_EXPOSURE_LIMITS,
    );
  }

  async alarm(): Promise<void> {
    const name = this.state.id.name;
    const day = Number(name?.slice(exposurePrefix.length));
    if (
      name === exposurePrefix + day &&
      Number.isSafeInteger(day) &&
      day >= 0 &&
      Date.now() >= (day + 2) * dayMs
    )
      await this.state.storage.deleteAll();
  }
}
