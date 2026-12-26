import { expect, test } from "vitest";
import { FaultArmory } from "../server.ts";

test("arming a fault for an unusable namespace does not widen it to every namespace", () => {
  const armory = new FaultArmory();
  for (const namespace of ["__proto__", "constructor", " prototype "]) {
    expect(() => armory.arm({ path: "/v1/chat", namespace, status: 503 })).toThrow(
      /Invalid fault namespace/,
    );
  }
  expect(armory.list()).toEqual([]);
  expect(armory.consume("GET", "/v1/chat", "tenant-a")).toBeUndefined();

  const scoped = armory.arm({ path: "/v1/chat", namespace: "tenant-a", status: 503 });
  expect(scoped.namespace).toBe("tenant-a");
  expect(armory.consume("GET", "/v1/chat", "tenant-b")).toBeUndefined();
  expect(armory.consume("GET", "/v1/chat", "tenant-a")?.status).toBe(503);
});
