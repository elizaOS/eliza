import { expect, test } from "vitest";
import {
  alertVariantWord,
  buttonSizeWord,
  buttonTypeWord,
  buttonVariantWord,
  labelWord,
  spinnerSizeWord,
} from "../src/lib/words.ts";

test("every shipped variant, size and type word reads as itself", () => {
  for (const word of ["info", "ok", "warn", "destructive"]) expect(alertVariantWord(word)).toBe(word);
  for (const word of ["primary", "secondary", "outline", "ghost", "destructive"]) expect(buttonVariantWord(word)).toBe(word);
  for (const word of ["sm", "md", "lg", "icon"]) expect(buttonSizeWord(word)).toBe(word);
  for (const word of ["sm", "md", "lg"]) expect(spinnerSizeWord(word)).toBe(word);
  for (const word of ["button", "submit", "reset"]) expect(buttonTypeWord(word)).toBe(word);
});

test("a descriptive word spelled with padding, case or invisible characters still names that word", () => {
  expect(alertVariantWord(" warn ")).toBe("warn");
  expect(alertVariantWord("DESTRUCTIVE")).toBe("destructive");
  expect(alertVariantWord("\u00a0Ok\u00a0")).toBe("ok");
  expect(alertVariantWord("wa\u200brn")).toBe("warn");
  expect(alertVariantWord("\ufeffinfo\u202e")).toBe("info");
  expect(buttonVariantWord(" Primary")).toBe("primary");
  expect(buttonVariantWord("GHOST ")).toBe("ghost");
  expect(buttonSizeWord(" LG ")).toBe("lg");
  expect(buttonSizeWord("Icon")).toBe("icon");
  expect(spinnerSizeWord("\tsm\n")).toBe("sm");
  expect(buttonTypeWord(" SUBMIT ")).toBe("submit");
  expect(buttonTypeWord("Reset")).toBe("reset");
});

test("a word that names nothing reads as no word, so the component default applies", () => {
  for (const word of ["", " ", "\u00a0", "\u200b", "warning", "warn ing", "destructiv", "error", 1, null, undefined, ["warn"]]) {
    expect(alertVariantWord(word)).toBeUndefined();
  }
  for (const word of ["", " ", "danger", "prim ary", 0, null, ["primary"]]) expect(buttonVariantWord(word)).toBeUndefined();
  for (const word of ["", "xl", "s m", "medium", null]) expect(buttonSizeWord(word)).toBeUndefined();
  for (const word of ["", "icon", "xl", null]) expect(spinnerSizeWord(word)).toBeUndefined();
  // An unreadable type word never submits a form.
  for (const word of ["", " ", "sub mit", "menu", 1, null, undefined]) expect(buttonTypeWord(word)).toBe("button");
});

test("a label that says nothing reads as the fallback accessible name", () => {
  expect(labelWord("Loading", "Loading")).toBe("Loading");
  expect(labelWord(" Saving your work ", "Loading")).toBe("Saving your work");
  expect(labelWord("Close dialog", "Close")).toBe("Close dialog");
  for (const word of ["", " ", "\u00a0\u200b", "\ufeff", 1, null, undefined]) {
    expect(labelWord(word, "Loading")).toBe("Loading");
    expect(labelWord(word, "Close")).toBe("Close");
  }
});
