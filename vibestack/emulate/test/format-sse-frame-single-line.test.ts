import { describe, expect, it } from "vitest";
import { formatSseFrame } from "../server.ts";

describe("formatSseFrame single-line fields", () => {
  it("lets no id or event forge another SSE field or frame", () => {
    const frame = formatSseFrame({ id: "1\ndata: forged", event: "x\n\ndata: forged2", data: "a\rb" });
    expect(frame).toBe("id: 1 data: forged\nevent: x data: forged2\ndata: a\ndata: b\n\n");
  });
});
