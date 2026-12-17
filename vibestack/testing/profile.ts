/** Fixed exploration profiles shared by Vitest and the spec command. `explore` is the seconds Bombadil runs on a page, Chrome's start included. */
export type TestProfile = "normal" | "nightly";

export const profiles = Object.freeze({
  normal: Object.freeze({ runs: 1_000, seed: 1, explore: 60 }),
  nightly: Object.freeze({ runs: 20_000, seed: 2, explore: 300 }),
});

export function profileText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim().toLowerCase().replace(/[\s_-]+/g, "")
}

export function profileName(value: string | undefined): TestProfile {
  if (value === undefined) return "normal";
  const plain = profileText(value);
  if (plain === "" || plain === "normal") return "normal";
  if (plain === "nightly") return "nightly";
  throw new RangeError(`unknown test profile: ${value}`);
}

export const profile = (name: string = "normal") => profiles[profileName(name)];
