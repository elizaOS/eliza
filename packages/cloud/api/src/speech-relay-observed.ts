import {
  inferenceStoreClient,
  inferenceStorePrefix,
} from "@elizaos/cloud-shared/lib/cache/readonly-inference-store";
import {
  BillingHoldActiveError,
  InsufficientCreditsError,
} from "@elizaos/cloud-shared/lib/services/credits";
import { loadSpeechRelayStanding } from "@elizaos/cloud-shared/lib/services/inference-admission-snapshot";
import { isInferenceAdmissionSnapshot } from "@elizaos/cloud-shared/lib/services/inference-policy-contract";
import { AllowanceExhaustedError } from "@elizaos/cloud-shared/lib/services/organization-inference-admission";
import { createDurableVoiceUsageStore } from "@elizaos/cloud-shared/lib/services/voice-usage-meter";
import { resolveVoiceUsageLimits } from "@elizaos/cloud-shared/lib/voice-session/config";
import type { AppEnv } from "@elizaos/cloud-shared/types/cloud-worker-env";
import {
  SPEECH_RELAY_BUDGET,
  type SpeechRelayCreditReservation,
} from "@elizaos/host/voice/speech-relay-session";
import {
  quotaDenial,
  resolveDay,
  type VoiceUsageStore,
} from "@elizaos/host/voice/usage";
import {
  reserveSpeechRelayAdmission,
  speechRelayWindowQuote,
} from "./speech-relay-admission";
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
  let admittedAt = 0;
  let tail = Promise.resolve();

  const refresh = () => {
    const task = tail
      .catch(() => {})
      .then(async () => {
        const usage = createDurableVoiceUsageStore(env);
        if (!usage) throw Error("Voice usage is unavailable");
        if (!ticket.caller.credential)
          throw Error("Speech credential is unavailable");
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
          Date.now() + 2 * SPEECH_RELAY_BUDGET.durationMs,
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
            until,
            credentialEnd: expiresAt ?? horizon,
          }),
          { ex: Math.max(1, Math.ceil((until - Date.now()) / 1000)) },
        );
      });
    tail = task;
    return task;
  };

  const assertCurrent = () => {
    if (!observed || Date.now() >= fundingEnd)
      throw Error("Speech funding or credential has expired");
  };
  const usageStore: VoiceUsageStore = {
    async checkAndRecord(_identity, requestedMinutes, requestedLimits) {
      const value = await inferenceStoreClient().get<unknown>(key);
      const entry: unknown =
        typeof value === "string" ? JSON.parse(value) : value;
      if (
        !entry ||
        typeof entry !== "object" ||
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
      admittedAt = Date.now();
      fundingEnd = Math.min(
        horizon,
        entry.credentialEnd,
        observed.subscriptionFunded && observed.authority.effectiveUntil
          ? Date.parse(observed.authority.effectiveUntil)
          : horizon,
      );
      assertCurrent();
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

  const reserve = (
    options: Parameters<typeof reserveSpeechRelayAdmission>[0],
  ): SpeechRelayCreditReservation => {
    assertCurrent();
    const funding = observed!;
    const quote = speechRelayWindowQuote(options.usdPerCredit);
    if (funding.billingHold)
      throw new BillingHoldActiveError(identity.organizationId, "0.000000");
    const balance = funding.subscriptionFunded
      ? funding.funding?.balanceUsd
      : funding.balance.balanceUsd;
    if (balance === undefined) throw Error("Speech funding is unavailable");
    if (balance < quote) {
      if (funding.subscriptionFunded)
        throw new AllowanceExhaustedError(
          quote,
          balance,
          funding.authority.effectiveUntil,
        );
      throw new InsufficientCreditsError(quote, balance);
    }
    const when = admittedAt;
    let admission: ReturnType<typeof reserveSpeechRelayAdmission> | undefined;
    let count: Promise<unknown> | undefined;
    return {
      beforeProviderDispatch: async () => assertCurrent(),
      supportsPerKindSettlement: true,
      async settle(details, kinds) {
        if (details.providerMayHaveStarted && !count) {
          const meter = createDurableVoiceUsageStore(env, () => when);
          if (!meter) throw Error("Voice usage is unavailable");
          count = meter.checkAndRecord(identity, 1, limits);
        }
        admission ??= reserveSpeechRelayAdmission(options).catch((error) => {
          admission = undefined;
          throw error;
        });
        const [outcome] = await Promise.all([
          admission.then((a) => a.settle(details, kinds)),
          count,
        ]);
        return outcome;
      },
    };
  };
  return { refresh, usageStore, reserve, fundingEnd: () => fundingEnd };
}
