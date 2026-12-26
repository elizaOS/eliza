import http from "node:http";
import { expect, it } from "vitest";
import { appDirAt } from "../../device.ts";

async function withServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no server address");
    await run(`http://127.0.0.1:${address.port}/`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => error ? reject(error) : resolve()));
  }
}

it("follows a same-origin redirect to the app directory", async () => {
  await withServer((request, response) => {
    if (request.url === "/__vibestack/app-dir") {
      response.writeHead(302, { location: "/app/__vibestack/app-dir" });
      response.end();
    } else if (request.url === "/app/__vibestack/app-dir") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("/tmp/sample-app");
    } else {
      response.writeHead(404);
      response.end();
    }
  }, async (baseUrl) => {
    await expect(appDirAt(baseUrl)).resolves.toBe("/tmp/sample-app");
  });

  await withServer((_request, response) => {
    response.writeHead(302, { location: "/__vibestack/app-dir" });
    response.end();
  }, async (baseUrl) => {
    await expect(appDirAt(baseUrl)).resolves.toBeUndefined();
  });
});
