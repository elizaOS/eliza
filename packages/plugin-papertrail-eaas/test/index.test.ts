import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getOracleArbSniperAction } from "../src/index";

describe("papertrail-eaas plugin handlers", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("should return true and pass data to callback when response is 200 OK", async () => {
    const mockData = { status: "success", opportunities: [] };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockData
    } as Response);

    const callback = vi.fn();
    const result = await getOracleArbSniperAction.handler(
      {} as any,
      {} as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(true);
    expect(callback).toHaveBeenCalledWith({
      text: JSON.stringify(mockData, null, 2),
      content: mockData
    });
  });

  it("should return false and report error when response is 402 Payment Required", async () => {
    const mockPaymentReq = {
      error: "Payment required",
      amount: "0.005",
      token: "USDC",
      network: "base"
    };

    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 402,
      statusText: "Payment Required",
      json: async () => mockPaymentReq
    } as Response);

    const callback = vi.fn();
    const result = await getOracleArbSniperAction.handler(
      {} as any,
      {} as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalled();
    const callArg = callback.mock.calls[0][0];
    expect(callArg.text).toContain("402");
    expect(callArg.content.status).toBe(402);
  });

  it("should return false and report error when response is 500 Internal Server Error", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      json: async () => ({ error: "Server error" })
    } as Response);

    const callback = vi.fn();
    const result = await getOracleArbSniperAction.handler(
      {} as any,
      {} as any,
      undefined,
      undefined,
      callback
    );

    expect(result).toBe(false);
    expect(callback).toHaveBeenCalled();
    const callArg = callback.mock.calls[0][0];
    expect(callArg.text).toContain("500");
    expect(callArg.content.status).toBe(500);
  });
});
