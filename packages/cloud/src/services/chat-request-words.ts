// spec/cloud/index.md, "Story: Use inference on my subscription or funded pilot account"
// eslint-disable-next-line no-control-regex -- Identifier words refuse whitespace, C0/C1 controls, DEL and invisible format characters instead of aliasing a clean model, tool or call identifier.
export const identifierWordPattern = /^[^\s\p{Cc}\p{Cf}]+$/u;
// eslint-disable-next-line no-control-regex -- A label keeps its spaces, but refuses controls and invisible format characters and must show something.
export const labelWordPattern = /^(?![\s\p{Cc}\p{Cf}]*$)[^\p{Cc}\p{Cf}]+$/u;
// eslint-disable-next-line no-control-regex -- A message name the wire already allowed empty stays empty; an invisible-only respelling is refused.
export const labelOrEmptyWordPattern = /^(?:|(?![\s\p{Cc}\p{Cf}]*$)[^\p{Cc}\p{Cf}]+)$/u;

export function readIdentifierWord(value: unknown): string | undefined {
  return typeof value === "string" && identifierWordPattern.test(value) ? value : undefined;
}

export function readLabelWord(value: unknown): string | undefined {
  return typeof value === "string" && labelWordPattern.test(value) ? value : undefined;
}
