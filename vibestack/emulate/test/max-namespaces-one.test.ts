import { expect, test } from "vitest";
import { createEmulatorServer } from "../server.ts";

test("maxNamespaces: 1 is a hard bound even with a default namespace", async () => {
  const server = await createEmulatorServer<{ ns: string }>({
    options: { maxNamespaces: 1 },
    createInitial: (ns) => ({ ns }),
    onRequest: () => undefined,
  });
  try {
    server.getState("a");
    expect(server.listNamespaces()).toEqual(["a"]);
    server.getState("b");
    expect(server.listNamespaces()).toEqual(["b"]);
  } finally {
    await server.stop();
  }
});
