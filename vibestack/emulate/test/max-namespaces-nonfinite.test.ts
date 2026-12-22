import { expect, test } from "vitest";
import { createEmulatorServer } from "../server.ts";

test("a non-finite maxNamespaces falls back to the default cap", async () => {
  const server = await createEmulatorServer<{ ns: string }>({
    options: { maxNamespaces: Number.NaN },
    createInitial: (ns) => ({ ns }),
    onRequest: () => undefined,
  });
  try {
    for (let i = 0; i < 300; i += 1) server.getState(`ns-${i}`);
    expect(server.listNamespaces().length).toBeLessThanOrEqual(256);
  } finally {
    await server.stop();
  }
});
