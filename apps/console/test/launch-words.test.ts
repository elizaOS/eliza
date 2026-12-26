// spec/console/index.md, "The console excludes its listed file-writing agent tools from a launch"
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fromAgent, launchPlugins, toAgent } from "../src/dev/launch.vibe";
import {
  FROM_AGENT_KIND_WORDS,
  RESTART_CAUSE_WORDS,
  TO_AGENT_KIND_WORDS,
  fromAgentKindWord,
  namingWord,
  restartCauseWord,
  toAgentKindWord,
} from "../src/dev/launch-words.vibe";

const module_ = { name: "@elizaos/plugin-clock", id: "/repo/packages/plugin-clock/src/index.vibe" };

describe("console launch message words", () => {
  it("reads every shipped kind and cause word through the one reader", () => {
    expect(Object.isFrozen(TO_AGENT_KIND_WORDS)).toBe(true);
    expect(Object.isFrozen(FROM_AGENT_KIND_WORDS)).toBe(true);
    expect(Object.isFrozen(RESTART_CAUSE_WORDS)).toBe(true);
    expect([...TO_AGENT_KIND_WORDS]).toEqual(["start", "swap", "invoked"]);
    expect([...FROM_AGENT_KIND_WORDS]).toEqual(["invoke", "console", "restart"]);
    expect([...RESTART_CAUSE_WORDS]).toEqual(["AdapterChanged", "AgentCrashed"]);
    for (const word of TO_AGENT_KIND_WORDS) expect(toAgentKindWord(word)).toBe(word);
    for (const word of FROM_AGENT_KIND_WORDS) expect(fromAgentKindWord(word)).toBe(word);
    for (const word of RESTART_CAUSE_WORDS) expect(restartCauseWord(word)).toBe(word);
    expect(toAgent({ kind: "start", plugins: [module_] })).toEqual({ kind: "start", plugins: [module_] });
    expect(toAgent({ kind: "swap", invalidate: ["/repo/a.vibe"], plugins: [module_] }))
      .toEqual({ kind: "swap", invalidate: ["/repo/a.vibe"], plugins: [module_] });
    expect(toAgent({ kind: "invoked", id: "call-1", answer: 42 })).toEqual({ kind: "invoked", id: "call-1", answer: 42 });
    expect(fromAgent({ kind: "invoke", id: "call-1", payload: { type: "custom" } }))
      .toEqual({ kind: "invoke", id: "call-1", payload: { type: "custom" } });
    expect(fromAgent({ kind: "console", event: { type: "agentUp" } })).toEqual({ kind: "console", event: { type: "agentUp" } });
    expect(fromAgent({ kind: "restart", cause: "AdapterChanged" })).toEqual({ kind: "restart", cause: "AdapterChanged" });
    expect(fromAgent({ kind: "restart", cause: "AgentCrashed" })).toEqual({ kind: "restart", cause: "AgentCrashed" });
  });

  it("refuses respelled, invisible, prototype and non-string kind and cause words", () => {
    for (const word of ["Start", " start", "start ", "started", "invoke", "__proto__", "constructor", "toString", ""]) {
      expect(toAgentKindWord(word)).toBeUndefined();
    }
    for (const word of ["Invoke", " invoke", "invoked", "restart\u200b", ""]) {
      expect(fromAgentKindWord(word)).toBeUndefined();
    }
    for (const word of ["adapterChanged", "AdapterChanged ", "AgentCrashed\u200b", "Crashed", ""]) {
      expect(restartCauseWord(word)).toBeUndefined();
    }
    for (const word of [undefined, null, 1, true, ["start"], { toString: () => "start" }]) {
      expect(toAgentKindWord(word)).toBeUndefined();
      expect(fromAgentKindWord(word)).toBeUndefined();
      expect(restartCauseWord(word)).toBeUndefined();
      expect(namingWord(word)).toBeUndefined();
    }
    expect(toAgent({ kind: "Start", plugins: [module_] })).toBeUndefined();
    expect(fromAgent({ kind: "restart", cause: "adapterChanged" })).toBeUndefined();
    expect(fromAgent({ kind: "restart" })).toBeUndefined();
    expect(toAgent(null)).toBeUndefined();
    expect(fromAgent("restart")).toBeUndefined();
    const arrayMessage = Object.assign([], { kind: "restart", cause: "AgentCrashed" });
    expect(fromAgent(arrayMessage)).toBeUndefined();
  });

  it("refuses naming words that name nothing", () => {
    expect(namingWord("@elizaos/plugin-clock")).toBe("@elizaos/plugin-clock");
    for (const word of ["", " ", " plugin", "plugin ", "plug\u200bin", "\ufeffplugin"]) {
      expect(namingWord(word)).toBeUndefined();
    }
    expect(toAgent({ kind: "invoked", id: "", answer: 1 })).toBeUndefined();
    expect(fromAgent({ kind: "invoke", id: " ", payload: null })).toBeUndefined();
    expect(toAgent({ kind: "start", plugins: [{ name: "", id: "/repo/x.vibe" }] })).toBeUndefined();
    expect(toAgent({ kind: "start", plugins: [{ name: "@elizaos/plugin-clock", id: "" }] })).toBeUndefined();
    expect(toAgent({ kind: "start", plugins: [module_, module_] })).toBeUndefined();
    expect(toAgent({ kind: "swap", invalidate: [""], plugins: [module_] })).toBeUndefined();
    expect(toAgent({ kind: "swap", invalidate: ["/repo/a.vibe", 1], plugins: [module_] })).toBeUndefined();
  });

  it("reads each message field once, so a flipping getter cannot split the verdict", () => {
    let reads = 0;
    const flipping = {
      get kind() {
        reads += 1;
        return reads === 1 ? "restart" : "invoke";
      },
      cause: "AgentCrashed",
    };
    expect(fromAgent(flipping)).toEqual({ kind: "restart", cause: "AgentCrashed" });
    expect(reads).toBe(1);
  });

  it("loads launch plugin names once each, refusing blank and duplicate names", () => {
    const directory = mkdtempSync(join(tmpdir(), "console-launch-words-"));
    const write = (name: string, document: unknown) => {
      const file = join(directory, name);
      writeFileSync(file, JSON.stringify(document));
      return file;
    };
    expect(launchPlugins(write("launch.json", {
      policy: { plugins: { load: ["@elizaos/plugin-clock", "", " @elizaos/plugin-notes", "@elizaos/plugin-clock", 1], product: "@elizaos/plugin-clock" } },
    }))).toEqual(["@elizaos/plugin-clock"]);
    expect(launchPlugins(write("null.json", null))).toEqual([]);
    expect(launchPlugins(write("array.json", []))).toEqual([]);
    expect(launchPlugins(write("blank-product.json", { policy: { plugins: { load: [], product: " " } } }))).toEqual([]);
  });
});
