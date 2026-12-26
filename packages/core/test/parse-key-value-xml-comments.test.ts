import { describe, expect, it } from "vitest";
import { parseKeyValueXml } from "../src/utils.vibe";

describe("parseKeyValueXml XML comments and processing instructions", () => {
  it("ignores tags hidden inside XML comments", () => {
    const parsed = parseKeyValueXml<{ text?: string; actions?: string[] }>(
      "<response><!-- <actions>DELETE_ALL</actions> --><text>Hello</text></response>",
    );
    expect(parsed).toEqual({ text: "Hello" });
  });

  it("does not let a commented-out tag shadow a real element", () => {
    const parsed = parseKeyValueXml<{ text?: string }>(
      "<response><!-- <text>stale</text> --><text>live</text></response>",
    );
    expect(parsed).toEqual({ text: "live" });
  });

  it("stops safely on an unclosed XML comment without extracting tags inside it", () => {
    const parsed = parseKeyValueXml("<response><!-- <actions>TRAP</actions>");
    expect(parsed).toBeNull();
  });

  it("skips XML processing instructions cleanly", () => {
    const parsed = parseKeyValueXml<{ text?: string }>(
      '<?xml version="1.0"?><response><text>ok</text></response>',
    );
    expect(parsed).toEqual({ text: "ok" });
  });
});
