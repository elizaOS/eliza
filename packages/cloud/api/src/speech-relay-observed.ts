import {
  inferenceStoreClient,
  inferenceStorePrefix,
} from "@elizaos/cloud-shared/lib/cache/readonly-inference-store";
import { BillingHoldActiveError } from "@elizaos/cloud-shared/lib/services/credits";
import { loadSpeechRelayStanding } from "@elizaos/cloud-shared/lib/services/inference-admission-snapshot";
import { isInferenceAdmissionSnapshot } from "@elizaos/cloud-shared/lib/services/inference-policy-contract";
import { createDurableVoiceUsageStore } from "@elizaos/cloud-shared/lib/services/voice-usage-meter";
import { resolveVoiceUsageLimits } from "@elizaos/cloud-shared/lib/voice-session/config";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import type { SpeechRelayCreditReservation } from "@elizaos/host/voice/speech-relay-session";
import {
  quotaDenial,
  resolveDay,
  type VoiceUsageStore,
} from "@elizaos/host/voice/usage";
import { reserveSpeechRelayAdmission } from "./speech-relay-admission";
import type { SpeechRelayBootstrap } from "./speech-relay-coordinator";

export function observedSpeechWindows(
  ticket: SpeechRelayBootstrap,
  horizon: number,
  env: AppEnv["Bindings"],
) {
  const identity = {
    organizationId: ticket.caller.user.organization_id,
    userId: ticket.caller.user.id,
  };
  const key = `${inferenceStorePrefix()}speech-session:${ticket.sessionId}:${ticket.tokenDigest}`;
  const limits = resolveVoiceUsageLimits(env);

  let fundingEnd = horizon;
  let observed:
    | NonNullable<
        Awaited<ReturnType<typeof loadSpeechRelayStanding>>
      >["funding"]
    | undefined;
  let tail = Promise.resolve();
  type Window = {
    day: string;
    quota: Awaited<ReturnType<VoiceUsageStore["checkAndRecord"]>> & {
      allowed: true;
    };
    hold: SpeechRelayCreditReservation;
    releaseUnused(): Promise<void>;
  };
  const ready = new Map<number, Window>();
  let next = 0;
  let closed = false;
  let allocating = Promise.resolve();
  let prepaid = false;

  const refresh = () => {
    const task = tail
      .catch(() => {})
      .then(async () => {
        const usage = createDurableVoiceUsageStore(env);
        if (!usage) throw Error("Voice usage is unavailable");
        if (!ticket.caller.credential)
          throw Error("Speech credential is unavailable");
        const checkedAt = Date.now();
        const [standing, daily] = await Promise.all([
          loadSpeechRelayStanding(
            identity.organizationId,
            ticket.caller.credential,
            ticket.mobileCredential === true,
          ),
          usage.observe(identity),
        ]);
        if (!standing) {
          await inferenceStoreClient().set(key, "null", { ex: 120 });
          return;
        }
        const { funding, expiresAt } = standing;
        const until = Math.min(
          horizon,
          expiresAt ?? horizon,
          checkedAt + 60_000,
        );
        if (until <= Date.now()) {
          await inferenceStoreClient().set(key, "null", { ex: 120 });
          return;
        }
        await inferenceStoreClient().set(
          key,
          JSON.stringify({
            funding,
            daily,
            checkedAt,
            until,
            credentialEnd: expiresAt ?? horizon,
          }),
          { ex: Math.max(1, Math.ceil((until - Date.now()) / 1000)) },
        );
        return { funding, until };
      });
    tail = task.then(
      () => {},
      () => {},
    );
    return task;
  };

  const assertCurrent = () => {
    if (!observed || Date.now() >= fundingEnd)
      throw Error("Speech funding or credential has expired");
  };
  const observeStanding = async () => {
    const value = await inferenceStoreClient().get<unknown>(key);
    const entry: unknown =
      typeof value === "string" ? JSON.parse(value) : value;
    if (
      !entry ||
      typeof entry !== "object" ||
      !("checkedAt" in entry) ||
      typeof entry.checkedAt !== "number" ||
      !Number.isSafeInteger(entry.checkedAt) ||
      entry.checkedAt > Date.now() ||
      Date.now() - entry.checkedAt >= 60_000 ||
      !("until" in entry) ||
      typeof entry.until !== "number" ||
      !Number.isSafeInteger(entry.until) ||
      Date.now() >= Math.min(horizon, entry.until) ||
      !("credentialEnd" in entry) ||
      typeof entry.credentialEnd !== "number" ||
      !Number.isSafeInteger(entry.credentialEnd) ||
      !("funding" in entry) ||
      !isInferenceAdmissionSnapshot(entry.funding) ||
      entry.funding.billingHold === undefined ||
      !("daily" in entry) ||
      !entry.daily ||
      typeof entry.daily !== "object"
    )
      throw Error("Speech authorization is unavailable");
    const d = entry.daily;
    if (
      !("day" in d) ||
      d.day !== resolveDay(Date.now()).day ||
      !("userUsedMinutes" in d) ||
      typeof d.userUsedMinutes !== "number" ||
      !Number.isFinite(d.userUsedMinutes) ||
      d.userUsedMinutes < 0 ||
      !("organizationUsedMinutes" in d) ||
      typeof d.organizationUsedMinutes !== "number" ||
      !Number.isFinite(d.organizationUsedMinutes) ||
      d.organizationUsedMinutes < 0
    )
      throw Error("Speech quota is unavailable");
    observed = entry.funding;
    fundingEnd = Math.min(
      horizon,
      entry.credentialEnd,
      entry.until,
      entry.checkedAt + 60_000,
      observed.subscriptionFunded && observed.authority.effectiveUntil
        ? Date.parse(observed.authority.effectiveUntil)
        : horizon,
    );
    assertCurrent();
    if (observed.billingHold)
      throw new BillingHoldActiveError(identity.organizationId, "0.000000");
    return {
      day: d.day,
      userUsedMinutes: d.userUsedMinutes,
      organizationUsedMinutes: d.organizationUsedMinutes,
    };
  };
  const usageStore: VoiceUsageStore = {
    async checkAndRecord(_identity, requestedMinutes, requestedLimits) {
      const d = await observeStanding();
      if (prepaid) {
        const window = ready.get(next);
        if (!window || requestedMinutes !== 1 || window.day !== d.day)
          throw Error("No prepared speech minute");
        return window.quota;
      }
      return (
        quotaDenial(
          d.organizationUsedMinutes,
          d.userUsedMinutes,
          requestedMinutes,
          requestedLimits,
          d.day,
        ) ?? {
          allowed: true,
          organizationUsedMinutes: d.organizationUsedMinutes + requestedMinutes,
          userUsedMinutes: d.userUsedMinutes + requestedMinutes,
          day: d.day,
        }
      );
    },
    async release() {},
  };

  type Options = Parameters<typeof reserveSpeechRelayAdmission>[0];
  const unused = {
    pcmBytes: 0,
    ttsCharacters: 0,
    providerMayHaveStarted: false,
    dispatched: { stt: false, tts: false },
  };
  const prepare = (window: number, options: Options) => {
    prepaid = true;
    const task = allocating
      .catch(() => {})
      .then(async () => {
        if (closed || window < next || ready.has(window) || window > next + 1)
          return;
        const at = Date.now();
        if (at >= horizon) throw Error("Speech session expired");
        const meter = createDurableVoiceUsageStore(env, () => at);
        if (!meter) throw Error("Speech quota unavailable");
        const quota = await meter.checkAndRecord(identity, 1, limits);
        if (!quota.allowed) throw Error("Speech quota exhausted");
        let returned: Promise<void> | undefined;
        const releaseUnused = () => (returned ??= meter.release(identity, 1));
        let hold: SpeechRelayCreditReservation;
        try {
          hold = await reserveSpeechRelayAdmission({
            ...options,
            preallocate: true,
          });
        } catch (error) {
          await releaseUnused();
          throw error;
        }
        if (closed || Date.now() >= horizon) {
          await Promise.all([hold.settle(unused), releaseUnused()]);
          return;
        }
        ready.set(window, {
          hold,
          quota,
          day: resolveDay(at).day,
          releaseUnused,
        });
      });
    allocating = task;
    return task;
  };
  const reserve = (options: Options): SpeechRelayCreditReservation => {
    assertCurrent();
    const window = options.window ?? 0;
    const prepared = ready.get(window);
    if (
      closed ||
      !prepared ||
      window !== next ||
      prepared.day !== resolveDay(Date.now()).day
    )
      throw Error("Speech window has no prepared funding");
    ready.delete(window);
    ++next;
    return {
      supportsPerKindSettlement: true,
      beforeProviderDispatch: async () => assertCurrent(),
      settle: async (details, kinds) => {
        if (!details.providerMayHaveStarted) await prepared.releaseUnused();
        return prepared.hold.settle(details, kinds);
      },
    };
  };
  const close = async () => {
    closed = true;
    const unusedWindows = [...ready.values()];
    ready.clear();
    await Promise.all(
      unusedWindows.flatMap((item) => [
        item.hold.settle(unused),
        item.releaseUnused(),
      ]),
    );
  };
  return {
    refresh,
    assertCurrent,
    observeStanding,
    usageStore,
    prepare,
    reserve,
    close,
    fundingEnd: () => fundingEnd,
  };
}
