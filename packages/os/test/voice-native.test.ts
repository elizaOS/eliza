import { expect, it } from "vitest";
import { driver as indicatorLease } from "./drivers/os__voice__indicatorLease.ts";
import { driver as invocation } from "./drivers/os__voice__invocation.ts";
import { driver as microphone } from "./drivers/os__voice__microphone.ts";
import { driver as speechOutput } from "./drivers/os__voice__speechOutput.ts";

it('Start voice from the current trusted gesture once (spec/os/voice/invocation.md, "Story: Start voice from a trusted gesture, once")', async () => {
  await using voice = invocation;
  await voice.reset();
  const key = "invocation";
  const take = () => voice.dispatch(key, { type: "take", session: 1, locked: false });
  await voice.dispatch(key, { type: "admitOwner", account: 1 });
  await voice.dispatch(key, { type: "bind", session: 1 });
  await voice.dispatch(key, { type: "arrive", caller: "OtherApp", locked: false });
  expect(await take()).toBe("accepted");
  expect((await voice.observe(key)).answer).toEqual({ tag: "OpenOnly" });
  await voice.dispatch(key, { type: "arrive", caller: "SystemUi", locked: false });
  expect(await take()).toBe("accepted");
  expect((await voice.observe(key)).answer).toEqual({ tag: "VoiceStart", origin: "System" });
  expect(await take()).toBe("refused");
  await voice.dispatch(key, { type: "arrive", caller: "SystemUi", locked: false });
  await voice.dispatch(key, { type: "elapse", ms: 5001 });
  expect(await take()).toBe("accepted");
  expect((await voice.observe(key)).answer).toEqual({ tag: "OpenOnly" });
}, 180_000);

it('Let SystemUI acknowledge capture and refuse a late renewal (spec/os/voice/indicatorLease.md, "Story: Never listen without a visible indicator"; spec/os/voice/indicatorLease.md, "Story: Acknowledge only what SystemUI itself measures")', async () => {
  await using lease = indicatorLease;
  await lease.reset();
  const listener = { foregroundUser: 0, primaryUser: true, uid: 10101, systemApp: true, privileged: true, signerAdmitted: true, matchesHost: true, solePackage: true, providerPackageMatches: true, providerUid: 10101 };
  const m = { recordingUid: listener.uid, silenced: false, surface: true, chip: true, display: "DisplayOn", msSinceTransition: 1000, shadeExpanded: false, statusBarHidden: false, keyguardShowing: false } as const;
  const acquire = { type: "acquire", listener, replied: true } as const;
  const renew = () => lease.dispatch("lease", { type: "renew", listener, m, replied: true }, "SystemUi");
  expect(await lease.dispatch("lease", acquire, "OtherCaller")).toBe("refused");
  expect(await lease.dispatch("lease", { ...acquire, listener: { ...listener, providerUid: 10102 } }, "SystemUi")).toBe("refused");
  expect(await lease.dispatch("lease", acquire, "SystemUi")).toBe("accepted");
  expect((await lease.observe("lease")).phase).toBe("Pending");
  await renew();
  expect(await lease.observe("lease")).toMatchObject({ phase: "Acknowledged", expiresAt: 3000, ack: { recording: true, chip: true, surface: true } });
  await lease.dispatch("lease", { type: "advance", ms: 3000 });
  expect(await lease.observe("lease")).toMatchObject({ phase: "Unleased", ended: "Expired" });
  await renew();
  expect(await lease.observe("lease")).toMatchObject({ phase: "Unleased", held: -1 });
}, 180_000);

it('Give the microphone to dictation only after the live capture releases its token (spec/os/voice/microphone.md, "Story: Share the microphone between live capture and dictation"; spec/os/voice/microphone.md, "Story: Dictate a draft while live capture was running")', async () => {
  await using mic = microphone;
  await mic.reset();
  const reserveDraft = () => mic.dispatch("slot", { type: "reserve", user: "DraftRecorder", reopen: false });
  await mic.dispatch("slot", { type: "reserve", user: "LiveCapture", reopen: false });
  await mic.dispatch("slot", { type: "opened" });
  await reserveDraft();
  expect(await mic.observe("slot")).toMatchObject({ refusal: "SlotBusy", slot: { phase: "Running", user: "LiveCapture", token: 1 } });
  await mic.dispatch("slot", { type: "requestDraft" });
  expect(await mic.dispatch("slot", { type: "released", token: 2 })).toBe("refused");
  expect(await mic.observe("slot")).toMatchObject({ draft: "Draining", slot: { phase: "Closing" } });
  expect(await mic.dispatch("slot", { type: "released", token: 1 })).toBe("accepted");
  expect((await mic.observe("slot")).draft).toBe("DraftAdmitted");
  await mic.dispatch("slot", { type: "reserve", user: "LiveCapture", reopen: true });
  expect((await mic.observe("slot")).refusal).toBe("FencedReopen");
  await reserveDraft();
  await mic.dispatch("slot", { type: "opened" });
  expect((await mic.observe("slot")).slot).toEqual({ phase: "Running", user: "DraftRecorder", token: 2 });
}, 180_000);

it(`Retire the warm-up for the first reply and silence it during calls (spec/os/voice/speechOutput.md, "Story: Prime the audio output without playing over anything"; spec/os/voice/speechOutput.md, "Story: Start a reply's audio promptly without playing over anything")`, async () => {
  await using output = speechOutput;
  await output.reset();
  expect(await output.dispatch("output", { type: "requestWarmup", id: 1 })).toBe("accepted");
  await output.dispatch("output", { type: "startSpeech", utteranceId: 3, granted: true });
  expect(await output.observe("output")).toMatchObject({ workers: [{ workerId: 1, closed: true }], speech: { tag: "Speaking", utteranceId: 3 } });
  expect(await output.dispatch("output", { type: "requestWarmup", id: 2 })).toBe("refused");
  expect(await output.dispatch("output", { type: "writeSpeech" })).toBe("accepted");
  expect(await output.observeOutput?.("output")).toEqual([{ tag: "FirstAudio", utteranceId: 3 }]);
  expect(await output.dispatch("output", { type: "writeSpeech" })).toBe("accepted");
  expect(await output.observeOutput?.("output")).toEqual([]);
  await output.dispatch("output", { type: "audioModeChanged", mode: "CallAudio" });
  expect((await output.observe("output")).speech).toEqual({ tag: "Silent" });
  expect(await output.dispatch("output", { type: "writeSpeech" })).toBe("refused");
  expect(await output.dispatch("output", { type: "requestWarmup", id: 3 })).toBe("refused");
}, 180_000);
