import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, it } from "vitest";
import * as model from "../gen/os__android__notificationMirror.ts";
import { orgJsonAdapterClasspath } from "./drivers/jvm-adapter.ts";

type Case = [readonly (boolean | number | string | string[])[], boolean];
const flags = [false, true];
const focused = { foreground: true, unlocked: true, focused: true, granted: true, featurePresent: true };

async function compare(cases: Case[]) {
  const main = "ai.eliza.plugins.notifications.MirrorDecisions";
  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", "java") : "java";
  const inputs = JSON.stringify(cases.map(([input]) => input));
  const result = execFileSync(java, ["-cp", await orgJsonAdapterClasspath(main), main, inputs], { encoding: "utf8", timeout: 120_000 });
  expect(JSON.parse(result)).toEqual(cases.map(([, expected]) => expected));
}

it('Collect only with consent and reject unavailable, changed and excess app selections (spec/os/android/notificationMirror.md, "Story: Mirror only the notifications I allowed")', async () => {
  const cases: Case[] = [];
  for (const granted of flags) for (const ownerEnabled of flags) for (const paused of flags) {
    const state = { ...model.initial, granted, ownerEnabled, paused };
    cases.push([["collect", ownerEnabled, paused, granted], model.collecting(state)]);
  }
  const full = Array.from({ length: model.maxSelectedApps }, (_, index) => String(index));
  const visible = [...full, "chat"];
  for (const changed of flags) {
    const state = { ...model.initial, selected: ["chat"], changedSigners: changed ? ["chat"] : [] };
    for (const requested of [[], ["chat"], ["missing"], full, visible]) {
      cases.push([["choose", requested, visible, changed], model.canChooseApps(state, state.revision, requested, visible, focused)]);
    }
  }
  await compare(cases);
}, 180_000);

it('Match collection, consent and the one-day history boundary (spec/os/android/notificationMirror.md, "Story: Keep a short private history only while I allow it")', async () => {
  const cases: Case[] = [];
  for (const granted of flags) for (const ownerEnabled of flags) for (const paused of flags) for (const historyConsent of flags) {
    cases.push([["history", granted, ownerEnabled, historyConsent, paused], model.keepsHistory({ ...model.initial, granted, ownerEnabled, paused, historyConsent })]);
  }
  const now = 1_700_000_000_000;
  for (const age of [-1, 0, model.historyRetentionMs - 1, model.historyRetentionMs, model.historyRetentionMs + 1]) {
    cases.push([["retain", now - age, now], model.retained(now - age, now)]);
  }
  await compare(cases);
}, 180_000);

it('Match native user, UID, signer and preview decisions to the model (spec/os/android/notificationMirror.md, "Story: Show only current notices from apps I picked")', async () => {
  const cases: Case[] = [];
  for (const source of ["ForeignAppNotice", "OtherUserNotice", "OwnAppNotice", "MismatchedUidNotice"] as const) {
    for (const state of [model.initial, { ...model.initial, selected: ["chat"] }, { ...model.initial, selected: ["chat"], changedSigners: ["chat"] }]) {
      const selected = state.selected.includes("chat") && !state.changedSigners.includes("chat");
      cases.push([["admit", source !== "OtherUserNotice", source === "OwnAppNotice", source !== "MismatchedUidNotice", selected], model.admitsNotice(state, source, "chat")]);
    }
  }
  for (const preview of flags) for (const secret of flags) {
    cases.push([["hide", preview, secret], model.rowContent(preview, secret ? "SecretNotice" : "PublicNotice") === "HiddenContent"]);
  }
  await compare(cases);
}, 180_000);

it('Refuse another key, a replaced notice, a secret or an intent belonging to another UID (spec/os/android/notificationMirror.md, "Story: Act on exactly the notice I see")', async () => {
  const active = model.connectListener({ ...model.initial, ownerEnabled: true, granted: true, selected: ["chat"] });
  const listed = model.listNotice(active, "key", "chat", 1, "ForeignAppNotice", true);
  const cases: Case[] = [];
  for (const key of ["key", "other"]) for (const at of [1, 2]) {
    const current = model.listNotice(listed, key, "chat", at, "ForeignAppNotice", true);
    const handle = current.handles.find((row) => row.key === key)?.handle;
    cases.push([["same", "key", 1, key, at], handle === listed.handles[0]?.handle]);
  }
  for (const look of ["PublicNotice", "SecretNotice"] as const) for (const intent of ["NoIntent", "OtherAppIntent", "PostingAppIntent"] as const) {
    const row = { tag: "CurrentRow", look, intent, clearable: true } as const;
    const result = model.requestAction(listed, 1, "OpenRow", focused, row, "AndroidReturned");
    cases.push([["open", look === "SecretNotice", intent !== "NoIntent", intent === "PostingAppIntent" ? 42 : 43, 42], result.out[0]?.tag === "ActionRequested"]);
    expect(result.state.handles).toEqual(listed.handles);
  }
  await compare(cases);
}, 180_000);
