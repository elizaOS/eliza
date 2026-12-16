import { expect, it } from "vitest";
import { driver } from "./drivers/os__appUpdate__policy.ts";

it('Wait for unmetered service and an idle phone, then report an unsaved update plan (spec/os/appUpdate/policy.md, "Story: Update my apps only when it is safe and on time"; spec/os/appUpdate/policy.md, "An unsaved ledger still returns the plan, with an alert")', async () => {
  await using scheduler = driver;
  await scheduler.reset();
  const signals = {
    charging: "FlagSet", battery: { tag: "GaugeAt", value: 80 }, thermal: { tag: "GaugeAt", value: 0 },
    idle: { tag: "GaugeAt", value: 30 }, network: "NetUnmetered", call: "FlagClear", media: "FlagClear",
    camera: "FlagClear", recording: "FlagClear", cast: "FlagClear", navigation: "FlagClear",
    criticalTask: "FlagClear", nextAlarm: { tag: "NoAlarmSet" },
  } as const;
  const download = {
    type: "runJob", job: "DownloadJob", signedLower: 1000, wall: 1620, signals, found: "TransferQueued",
    pending: { tag: "NothingPending" }, activated: "NotEnabled", jitter: 0, ending: "Saved",
  } as const;
  const activation = { ...download, job: "ActivationJob", activated: "ActivationStarted", pending: { tag: "Prepared", preparedPlan: 8 } } as const;
  const key = "device";
  await scheduler.dispatch(key, { ...download, signals: { ...signals, network: "NetMetered" } });
  expect(await scheduler.observeOutput?.(key)).toMatchObject([{
    decision: { blockers: [{ tag: "NetworkMetered" }] }, download: { tag: "DownloadAfter", downloadDelay: 15 },
  }]);
  expect((await scheduler.observe(key)).lastOutcome).toEqual({ tag: "DownloadDeferred" });
  await scheduler.dispatch(key, download);
  expect((await scheduler.observe(key)).lastOutcome).toEqual({ tag: "Downloaded", downloaded: "TransferQueued" });
  await scheduler.dispatch(key, { ...activation, signals: { ...signals, call: "FlagSet" } });
  expect(await scheduler.observeOutput?.(key)).toMatchObject([{
    decision: { blockers: [{ tag: "SignalUnmet", signal: "Call" }] }, runOutcome: { tag: "ActivationDeferred" },
  }]);
  await scheduler.dispatch(key, activation);
  const saved = await scheduler.observe(key);
  expect(saved.lastOutcome).toEqual({ tag: "Activated", activation: "ActivationStarted" });
  await scheduler.dispatch(key, { ...download, ending: "Unsaved" });
  expect(await scheduler.observeOutput?.(key)).toMatchObject([{
    alert: { level: "AlertRaised", reasons: ["StateUnsaved"] }, runOutcome: { tag: "Downloaded", downloaded: "TransferQueued" },
  }]);
  expect(await scheduler.observe(key)).toEqual(saved);
}, 180_000);
