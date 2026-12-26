// spec/cloud/deployment.md, "Story: Configure a deployment from one reviewed profile"
// eslint-disable-next-line no-control-regex -- A profile label must show something and refuses control, format, unassigned, private-use and invisible filler characters (the joining ZWNJ/ZWJ excepted).
export const profileWordPattern =
  /^(?![\s\p{M}\p{C}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\uffa0\ufffc]*$)(?:[^\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\uffa0\ufffc]|[\u200c\u200d])+$/u;

export function readProfileWord(value: unknown): string | undefined {
  return typeof value === "string" && profileWordPattern.test(value) ? value : undefined;
}
