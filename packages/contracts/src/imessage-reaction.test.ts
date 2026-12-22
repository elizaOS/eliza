import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  IMESSAGE_CLASSIC_REACTIONS,
  isImessageQuestion,
  parseImessageReaction,
} from "./imessage-reaction.ts";

const accepted = [
  ...IMESSAGE_CLASSIC_REACTIONS,
  "😀",
  "❤",
  "❤️",
  "👍🏽",
  "👩🏽‍💻",
  "👨‍👩‍👧‍👦",
  "🇯🇵",
  "1️⃣",
  "#️⃣",
  "🏳️‍🌈",
  "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
];
const rejected: unknown[] = [
  undefined,
  null,
  {},
  1,
  "",
  "none",
  "Like",
  "+like",
  "-love",
  "+😂",
  "-😂",
  "😀😀",
  "👍 🥳",
  "great 👍",
  "ok",
  "1",
  "#",
  "*",
  "🏽",
  "🇯",
  "\u200d",
  "a\u200d",
  "😀\n",
  "😀\u200b",
  "\u202e😀",
  " 😀",
  "😀 ",
  "❤︎",
  "☀️hello",
  "A️",
];

describe("one canonical add-only reaction choice", () => {
  for (const value of accepted)
    test(`accept ${JSON.stringify(value)}`, () =>
      assert.equal(parseImessageReaction(value), value));
  for (const value of rejected)
    test(`reject ${JSON.stringify(value)}`, () =>
      assert.equal(parseImessageReaction(value), undefined));
});

describe("generic iMessage question hint", () => {
  test("accepts trailing ASCII and fullwidth question marks only", () => {
    assert.equal(isImessageQuestion("Are you free tonight?"), true);
    assert.equal(isImessageQuestion("  What time？  "), true);
    assert.equal(isImessageQuestion("SHOW MY NETWORK PROFILE"), false);
    assert.equal(isImessageQuestion("show my network profile."), false);
    assert.equal(isImessageQuestion("Show my network profile!"), false);
    assert.equal(isImessageQuestion("Sounds good."), false);
    assert.equal(isImessageQuestion(""), false);
  });
});
