// One shared reader for the descriptive words a caller picks a component
// with: the Alert and Button variant words, the Button and Spinner size
// words, the Button type word, and the accessible-name label words the
// Spinner and the Dialog close button carry. These words describe rather
// than authorise, so a spelling that differs only by padding, case or
// invisible characters still names the same word and is read as that word:
// a padded or upper-case "warn" must still interrupt a screen reader, and a
// padded "destructive" must still be styled as destructive, instead of
// silently falling back to the quiet default. A word that names nothing in
// its table (blank, spaced inside, or unknown) reads as no word, so the
// component's own default applies. A label that says nothing once padding
// and invisible characters are removed reads as the component's fallback
// name, never as an empty accessible name. Non-strings are never coerced.

const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u202a-\u202e\u2066-\u2069]/g;

function descriptiveWord<T extends string>(table: readonly T[], word: unknown): T | undefined {
  if (typeof word !== "string") return undefined;
  const folded = word.replace(INVISIBLE, "").trim().toLowerCase();
  return (table as readonly string[]).includes(folded) ? (folded as T) : undefined;
}

export const ALERT_VARIANT_WORDS = ["info", "ok", "warn", "destructive"] as const;
export type AlertVariantWord = (typeof ALERT_VARIANT_WORDS)[number];

export const BUTTON_VARIANT_WORDS = ["primary", "secondary", "outline", "ghost", "destructive"] as const;
export type ButtonVariantWord = (typeof BUTTON_VARIANT_WORDS)[number];

export const BUTTON_SIZE_WORDS = ["sm", "md", "lg", "icon"] as const;
export type ButtonSizeWord = (typeof BUTTON_SIZE_WORDS)[number];

export const SPINNER_SIZE_WORDS = ["sm", "md", "lg"] as const;
export type SpinnerSizeWord = (typeof SPINNER_SIZE_WORDS)[number];

export const BUTTON_TYPE_WORDS = ["button", "submit", "reset"] as const;
export type ButtonTypeWord = (typeof BUTTON_TYPE_WORDS)[number];

export function alertVariantWord(word: unknown): AlertVariantWord | undefined {
  return descriptiveWord(ALERT_VARIANT_WORDS, word);
}

export function buttonVariantWord(word: unknown): ButtonVariantWord | undefined {
  return descriptiveWord(BUTTON_VARIANT_WORDS, word);
}

export function buttonSizeWord(word: unknown): ButtonSizeWord | undefined {
  return descriptiveWord(BUTTON_SIZE_WORDS, word);
}

export function spinnerSizeWord(word: unknown): SpinnerSizeWord | undefined {
  return descriptiveWord(SPINNER_SIZE_WORDS, word);
}

/** A type word that names nothing reads as "button", so an unreadable word never submits a form. */
export function buttonTypeWord(word: unknown): ButtonTypeWord {
  return descriptiveWord(BUTTON_TYPE_WORDS, word) ?? "button";
}

/** The accessible name a label carries, or the fallback when the label says nothing. */
export function labelWord(word: unknown, fallback: string): string {
  if (typeof word !== "string") return fallback;
  const said = word.replace(INVISIBLE, "").trim();
  return said === "" ? fallback : said;
}
