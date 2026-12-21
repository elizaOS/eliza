// spec/cloud/services/maps.md, "Story: Answer a maps request once and pay for it once"
// eslint-disable-next-line no-control-regex -- A maps label keeps its spaces and line breaks, but refuses other controls and invisible format characters (the joining ZWNJ/ZWJ excepted) and must show something.
export const labelWordPattern = /^(?![\s\p{Cc}\p{Cf}]*$)(?:[^\p{Cc}\p{Cf}]|[\t\n\r\u200c\u200d])+$/u;

export function readLabelWord(value: unknown): string | undefined {
  return typeof value === "string" && labelWordPattern.test(value) ? value : undefined;
}
