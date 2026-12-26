import http from "node:http";
import { expect, test } from "vitest";
import { wrapEmulateService } from "../registry.ts";

function getWithHost(port: number, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/probe", setHost: false, headers: { host } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("a malformed or userinfo Host header does not pick the wrapped origin", async () => {
  const seen: string[] = [];
  const wrapped = await wrapEmulateService({
    service: "probe",
    target: (request: Request) => {
      seen.push(request.url);
      return new Response("ok");
    },
  });
  try {
    for (const host of ["evil.test:99999", "victim@evil.test"]) {
      const res = await getWithHost(wrapped.port, host);
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok");
    }
    expect(seen).toEqual([`${wrapped.origin}/probe`, `${wrapped.origin}/probe`]);
  } finally {
    await wrapped.stop();
  }
});
