import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { ChatRequest } from "../src/services/chat-request.schema.ts";

const decode = Schema.decodeUnknownOption(ChatRequest);
const call = (id: string) => ({ id, type: "function", function: { name: "lookup", arguments: "{}" } });
const answer = (tool_call_id: string) => ({ role: "tool", tool_call_id, content: "done" });
const request = (messages: ReadonlyArray<unknown>) => ({ model: "chat", messages });

describe("ChatRequest tool calls", () => {
  it("accepts each tool call announced and answered once", () => {
    const messages = [
      { role: "assistant", tool_calls: [call("call_1"), call("call_2")] },
      answer("call_1"),
      answer("call_2"),
    ];
    expect(decode(request(messages))._tag).toBe("Some");
  });

  it("refuses one tool call id announced twice", () => {
    const messages = [{ role: "assistant", tool_calls: [call("call_1"), call("call_1")] }];
    expect(decode(request(messages))._tag).toBe("None");
  });

  it("refuses one tool call answered twice", () => {
    const messages = [
      { role: "assistant", tool_calls: [call("call_1")] },
      answer("call_1"),
      answer("call_1"),
    ];
    expect(decode(request(messages))._tag).toBe("None");
  });
});
