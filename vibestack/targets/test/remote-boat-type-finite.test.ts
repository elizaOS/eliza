import { describe, expect, it } from "vitest";
import { boatTypeFor } from "../../remote/boat.ts";

const GB = 1024 ** 3;

describe("boatTypeFor", () => {
  it("chooses no boat type from a need that is not finite", () => {
    expect(boatTypeFor(Number.NaN, 1)).toBe("small");
    expect(boatTypeFor(3 * GB, Number.NaN)).toBe("small");
    expect(boatTypeFor(-3 * GB, -1)).toBe("small");
    expect(boatTypeFor(3 * GB, 1, "huge" as never)).toBe("small");
    expect(boatTypeFor(10 * GB, 8)).toBe("large");
    expect(boatTypeFor(10 * GB, 8, "default")).toBe("default");
    expect(boatTypeFor(100 * GB, 1)).toBe("xlarge");
  });
});
