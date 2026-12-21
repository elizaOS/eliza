import http from "node:http";
import { expect, test } from "vitest";
import { appDirAt } from "../../device.ts";

test("the app dir is asked under a base path spelled without its trailing slash", async () => {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url ?? "");
    res.end("/srv/app");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    await expect(appDirAt(`http://127.0.0.1:${port}/app?from=link#top`)).resolves.toBe("/srv/app");
    expect(asked).toEqual(["/app/__vibestack/app-dir"]);
  } finally {
    server.close();
  }
});
