// spec/console/index.md, "Story: See each saved change reach my running agent"; spec/console/index.md, "Story: Reach my running agent only from my own console"
import { cpSync, existsSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Duration, Effect } from "effect";
import { chromium, type Page } from "playwright";
import { expect, it } from "vitest";
import { serveConsole } from "../src/dev/environment.vibe";

const consoleRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtureName = "console-fixture";
const consoleStory = `[data-story='spec/console/index.md, "Story: See each saved change reach my running agent"']`;
const changes = (page: Page) => page.getByRole("list", { name: "Changes", exact: true }).and(page.locator(`${consoleStory}[data-quint="logged"]`));

interface HmrMessage {
  readonly type: string;
  readonly event?: string;
  readonly data?: unknown;
  readonly updates?: readonly { readonly path: string; readonly acceptedPath: string }[];
}

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly json: unknown;
}

function fixturePlugin(pong: number, path = "/api/fixture/ping"): string {
  return `export default {
  name: ${JSON.stringify(fixtureName)},
  description: "A plugin the console swaps while its agent runs.",
  actions: [{ name: "FIXTURE_ECHO", description: "Echo the owner.", validate: () => Promise.resolve(true), handler: () => Promise.resolve({ success: true, text: "echo" }) }],
  routes: [{ method: "GET", path: ${JSON.stringify(path)}, handler: () => Promise.resolve({ status: 200, body: { pong: ${pong} } }) }],
}
`;
}

function verdictOf(data: unknown) {
  const { type, name, verdict } = data as { type: string; name: string; verdict: unknown };
  return { type, name, verdict };
}

function scratchConsole(): string {
  mkdirSync(join(consoleRoot, ".cache"), { recursive: true });
  const scratch = mkdtempSync(join(consoleRoot, ".cache", "console-"));
  for (const entry of ["package.json", "index.html", "vite.config.ts", "src", "gen"]) cpSync(join(consoleRoot, entry), join(scratch, entry), { recursive: true });
  const tsconfig = JSON.parse(readFileSync(join(consoleRoot, "tsconfig.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(scratch, "tsconfig.json"), JSON.stringify({ ...tsconfig, extends: join(consoleRoot, "../../tsconfig.base.json") }));
  for (const entry of ["package.json", "tokens.json", "generated"]) cpSync(join(consoleRoot, "../../packages/design-system", entry), join(scratch, "packages/design-system", entry), { recursive: true });
  mkdirSync(join(scratch, "fixture"));
  writeFileSync(join(scratch, "fixture/package.json"), JSON.stringify({ name: fixtureName, private: true, type: "module", exports: "./index.js" }));
  writeFileSync(join(scratch, "fixture/index.js"), fixturePlugin(1));
  mkdirSync(join(scratch, "node_modules/@repo"), { recursive: true });
  symlinkSync("../fixture", join(scratch, "node_modules", fixtureName));
  symlinkSync("../../packages/design-system", join(scratch, "node_modules/@repo/design-system"));
  writeFileSync(join(scratch, "launch.json"), JSON.stringify({
    schema: 1,
    character: { name: "Eliza", system: "You are the agent under development in the console." },
    policy: { actions: { allowed: ["REPLY", "IGNORE", "NONE", "FIXTURE_ECHO"] }, plugins: { load: [], product: fixtureName } },
    model: { backend: "none" },
    embeddings: "none",
    persistMemory: true,
    callerRole: "owner",
  }));
  return scratch;
}


function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function call(port: number, path: string, headers: Record<string, string>, method = "GET", body?: unknown): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: "localhost", port, path, method, headers: { host: `localhost:${port}`, ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: response.statusCode ?? 0, headers: response.headers, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text });
      });
    });
    sent.once("error", reject);
    sent.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function hmrMessages(url: string, token: string) {
  const socket = new WebSocket(`${url.replace("http", "ws")}?token=${token}`, "vite-hmr");
  const seen: HmrMessage[] = [];
  const waiting = new Set<{ match: (message: HmrMessage) => boolean; resolve: (message: HmrMessage) => void }>();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as HmrMessage;
    seen.push(message);
    for (const waiter of waiting) if (waiter.match(message)) {
      waiting.delete(waiter);
      waiter.resolve(message);
    }
  });
  return {
    seen,
    close: () => socket.close(),
    next: (match: (message: HmrMessage) => boolean) => new Promise<HmrMessage>((resolve) => waiting.add({ match, resolve })),
    agent: (type: string) => (message: HmrMessage) => message.event === "eliza:agent" && (message.data as { type?: unknown } | undefined)?.type === type,
  };
}

it("A saved plugin swaps inside the running agent, keeping its conversations, and the console page takes each saved change without reloading (spec/console/index.md, \"Story: See each saved change reach my running agent\"; spec/agent/plugins/profile.md, \"Story: Swap a listed plugin's code while the agent runs\"; spec/console/index.md, \"The proxy adds the bearer only for a same-origin caller holding the console session\"; spec/console/index.md, \"The launch token leaves the console server only in the launch frame and the proxied bearer\")", async () => {
  const scratch = scratchConsole();
  const port = await freePort();
  const { server, directory } = await serveConsole({ root: pathToFileURL(`${scratch}/`), launch: pathToFileURL(join(scratch, "launch.json")), port });
  const browser = await chromium.launch();
  const url = `http://localhost:${port}/`;
  const hmr = hmrMessages(url, server.config.webSocketToken);
  try {
    const up = (await hmr.next(hmr.agent("agentUp"))).data as { instance: string; epoch: number; plugins: string[] };
    expect(up).toMatchObject({ epoch: 1, plugins: [fixtureName] });

    const page = await browser.newPage();
    page.setDefaultTimeout(120_000);
    await page.goto(url, { timeout: 300_000 });
    const [cookie] = await page.context().cookies();
    const session = { cookie: `${cookie.name}=${cookie.value}`, "sec-fetch-site": "same-origin" };
    const write = { ...session, origin: `http://localhost:${port}`, "content-type": "application/json" };
    const plugins = page.getByRole("navigation", { name: "Plugins", exact: true }).and(page.locator(`${consoleStory}[data-quint="servedPlugins"]`));
    const plugin = plugins.getByRole("button", { name: fixtureName, exact: true }).and(page.locator(`${consoleStory}[data-quint="focusOn"]`));
    expect(await plugin.getAttribute("aria-pressed")).toBe("false");
    await plugin.click();
    await expect.poll(() => plugin.getAttribute("aria-pressed")).toBe("true");
    await page.getByLabel("Filter").fill("fixture");
    await page.evaluate(() => Object.assign(window, { consoleLoaded: "first" }));
    const kept = async () => ({
      loaded: await page.evaluate(() => Reflect.get(window, "consoleLoaded") as string | undefined),
      filter: await page.getByLabel("Filter").inputValue(),
      focused: await plugin.getAttribute("aria-pressed"),
    });

    const conversation = await call(port, "/agent/api/conversations", write, "POST", { title: "Kept across swaps" });
    const before = {
      ping: (await call(port, "/agent/api/fixture/ping", session)).json,
      instance: ((await call(port, "/agent/api/status", session)).json as { serverInstanceId: string }).serverInstanceId,
    };
    const refusals = await Promise.all([
      call(port, "/agent/api/status", { ...session, "sec-fetch-site": "same-site", origin: "http://localhost:3999" }),
      call(port, "/agent/api/status", {}),
      call(port, "/agent/api/status", { ...session, "sec-fetch-site": "cross-site", origin: "http://192.168.1.9" }),
      call(port, "/agent/api/status", { ...session, host: "evil.local" }),
      call(port, "/agent/api/status", { "sec-fetch-site": "same-origin" }),
      call(port, "/agent/api/conversations", { ...write, origin: "http://localhost:3999" }, "POST", { title: "Refused" }),
      call(port, "/launch.json", session),
      call(port, `/@fs${join(scratch, "launch.json")}`, session),
      call(port, `/@fs${join(directory, "state", readdirSync(join(directory, "state"), { recursive: true, withFileTypes: true }).find((entry) => entry.isFile())?.name ?? "")}`, session),
    ]);

    expect(resolve(server.config.cacheDir)).toBe(join(scratch, "node_modules", ".vite"));
    const other = join(scratch, ".cache", "console-peer");
    mkdirSync(other, { recursive: true });
    for (const entry of ["index.html", "tsconfig.json"]) cpSync(join(scratch, entry), join(other, entry));
    writeFileSync(join(scratch, "src/Console.tsx"), readFileSync(join(scratch, "src/Console.tsx"), "utf8").replace("`Epoch ${link.epoch}`", "`Agent epoch ${link.epoch}`"));
    await page.getByRole("heading", { level: 1, name: "Agent epoch 1" }).waitFor();
    const afterComponent = await kept();
    const rewired = hmr.next((message) => message.updates?.some((update) => update.acceptedPath === "/src/agent.vibe") === true);
    writeFileSync(join(scratch, "src/agent.vibe"), `${readFileSync(join(scratch, "src/agent.vibe"), "utf8")}\n`);
    const takenBy = (await rewired).updates?.filter((update) => /\.tsx$/.test(update.path)).map((update) => `${update.path} takes ${update.acceptedPath}`);
    await page.getByRole("heading", { level: 1, name: "Agent epoch 1" }).waitFor();
    const afterVibe = await kept();
    const primary = "oklch(0.45 0.2 140)";
    const tokensFile = join(scratch, "packages/design-system/tokens.json");
    const restyled = hmr.next((message) => message.event === "vibestack:tokens");
    const tokens = JSON.parse(readFileSync(tokensFile, "utf8")) as { color: { light: Record<string, string> } };
    writeFileSync(tokensFile, JSON.stringify({ ...tokens, color: { ...tokens.color, light: { ...tokens.color.light, primary } } }, null, 2));
    await restyled;
    await page.waitForFunction((value) => getComputedStyle(document.documentElement).getPropertyValue("--primary").trim() === value, primary);
    const afterTokens = await kept();

    const swapped = hmr.next(hmr.agent("swapDone"));
    writeFileSync(join(scratch, "fixture/index.js"), fixturePlugin(2));
    const v2 = verdictOf((await swapped).data);
    await changes(page).getByText(/generation 2/).waitFor({ timeout: 60_000 });
    const after = {
      ping: (await call(port, "/agent/api/fixture/ping", session)).json,
      instance: ((await call(port, "/agent/api/status", session)).json as { serverInstanceId: string }).serverInstanceId,
      conversations: JSON.stringify((await call(port, "/agent/api/conversations", session)).json).includes("Kept across swaps"),
    };

    const unloaded = hmr.next(hmr.agent("notLoaded"));
    writeFileSync(join(scratch, "fixture/index.js"), "export default {");
    const broken = (await unloaded).data;
    await changes(page).getByRole("img", { name: "NotLoaded", exact: true }).first().waitFor();
    const claimed = hmr.next(hmr.agent("swapDone"));
    writeFileSync(join(scratch, "fixture/index.js"), fixturePlugin(3, "/api/conversations/fixture"));
    const claim = verdictOf((await claimed).data);
    const stillV2 = (await call(port, "/agent/api/fixture/ping", session)).json;

    const returning = await browser.newPage();
    await returning.goto(url);
    const history = changes(returning);
    await history.getByText("RouteClaimed").waitFor();
    expect(await history.getByText(/generation 2/).count()).toBe(1);
    await returning.reload();
    await history.getByText("RouteClaimed").waitFor();
    expect(await history.getByText(/generation 2/).count()).toBe(1);
    await returning.close();

    const reports = JSON.stringify(hmr.seen.filter((message) => message.event === "eliza:agent"));
    expect({
      up: up.instance === before.instance,
      conversation: conversation.status,
      before: before.ping,
      refusals: refusals.map(({ status }) => status),
      allowOrigin: refusals.filter(({ headers }) => headers["access-control-allow-origin"] !== undefined).length,
      v2,
      after,
      kept: after.instance === before.instance,
      broken,
      claim,
      stillV2,
      afterComponent,
      takenBy,
      afterVibe,
      afterTokens,
      reportsHoldNoPathOrToken: !reports.includes(scratch) && !reports.includes(directory) && !/[A-Za-z0-9_-]{43}/.test(reports),
    }).toEqual({
      up: true,
      conversation: 201,
      before: { pong: 1 },
      refusals: [403, 403, 403, 403, 403, 403, 403, 403, 403],
      allowOrigin: 0,
      v2: { type: "swapDone", name: fixtureName, verdict: { tag: "Swapped", name: fixtureName, generation: 2 } },
      after: { ping: { pong: 2 }, instance: before.instance, conversations: true },
      kept: true,
      broken: { type: "notLoaded", name: fixtureName, loadCause: "ImportFailed" },
      claim: { type: "swapDone", name: fixtureName, verdict: { tag: "Restored", name: fixtureName, cause: "RouteClaimed" } },
      stillV2: { pong: 2 },
      afterComponent: { loaded: "first", filter: "fixture", focused: "true" },
      takenBy: ["/src/main.tsx takes /src/agent.vibe"],
      afterVibe: { loaded: "first", filter: "fixture", focused: "true" },
      afterTokens: { loaded: "first", filter: "fixture", focused: "true" },
      reportsHoldNoPathOrToken: true,
    });
  } finally {
    hmr.close();
    await browser.close();
    await server.close();
    expect(existsSync(directory)).toBe(false);
    rmSync(scratch, { recursive: true, force: true });
  }
}, 900_000);

it(`Fresh and returning console tabs show all five failed boots and the stopped agent (spec/console/index.md, "Restarting leads to Serving or Down"; spec/console/index.md, "Opening or reconnecting a tab shows the server's current link and recent reports")`, async () => {
  const scratch = scratchConsole();
  const launch = join(scratch, "launch.json");
  const document = JSON.parse(readFileSync(launch, "utf8")) as Record<string, unknown>;
  writeFileSync(launch, JSON.stringify({ ...document, schema: 0 }));
  const port = await freePort();
  const root = pathToFileURL(scratch + "/");
  const { server } = await serveConsole({ root, launch: pathToFileURL(launch), port });
  const url = "http://localhost:" + port + "/";
  const hmr = hmrMessages(url, server.config.webSocketToken);
  const exited = hmr.agent("agentExited");
  const down = hmr.next((message) => exited(message) && hmr.seen.filter(exited).length === 5);
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  try {
    const returning = await browser.newPage();
    await returning.goto(url);
    await down;
    const fresh = await browser.newPage();
    await fresh.goto(url);
    await returning.reload();
    for (const tab of [fresh, returning]) {
      await tab.getByRole("heading", { name: "Down" }).waitFor({ timeout: 15_000 });
      expect(await changes(tab).getByRole("listitem").count()).toBe(5);
      expect(await tab.getByRole("navigation", { name: "Plugins", exact: true }).count()).toBe(0);
    }
  } finally {
    hmr.close();
    await browser.close();
    await server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);

it("Closing the console and restarting an agent stop replies even if it ignores SIGTERM (spec/console/index.md, \"Story: See each saved change reach my running agent\"; spec/console/index.md, \"Restarting leads to Serving or Down\")", async () => {
  const scratch = scratchConsole();
  const restarting = join(scratch, "restarting");
  const ready = join(scratch, "runner-ready");
  const marker = join(scratch, "marker.txt");
  const lateReply = join(scratch, "late-reply");
  writeFileSync(join(scratch, "src/dev/runner.vibe"), 'import "./shutdown-fixture.ts"\n');
  writeFileSync(join(scratch, "src/dev/shutdown-fixture.ts"), `import { existsSync, writeFileSync } from "node:fs"
import { Duration, Effect } from "effect"
process.on("SIGTERM", () => {
  process.send?.({ kind: "invoke", id: "closing", payload: { type: "custom", event: "vite:invoke", data: { name: "getBuiltins", data: [] } } })
  void Effect.runPromise(Effect.sleep(Duration.seconds(15))).then(() => {
    writeFileSync(${JSON.stringify(marker)}, "")
    process.exit(0)
  })
})
process.on("message", (message: { kind: string }) => {
  if (message.kind === "invoked") writeFileSync(${JSON.stringify(lateReply)}, "")
})
process.stdin.resume()
if (existsSync(${JSON.stringify(restarting)})) writeFileSync(${JSON.stringify(ready)}, "")
else {
  writeFileSync(${JSON.stringify(restarting)}, "")
  process.send?.({ kind: "restart", cause: "AdapterChanged" })
}
`);
  const port = await freePort();
  const { server, directory } = await serveConsole({ root: pathToFileURL(`${scratch}/`), launch: pathToFileURL(join(scratch, "launch.json")), port });
  let shutdown: Promise<void> | undefined;
  try {
    await expect.poll(() => existsSync(ready), { interval: 100, timeout: 60_000 }).toBe(true);
    const closing = server.close();
    shutdown = closing;
    await Effect.runPromise(Effect.timeout(Effect.promise(() => closing), Duration.seconds(60)));
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(lateReply)).toBe(false);
  } finally {
    const closing = shutdown ?? server.close();
    await Effect.runPromise(Effect.timeoutOption(Effect.promise(() => closing.catch(() => undefined)), Duration.seconds(65)));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 300_000);

it("A plugin that cannot be imported at boot is reported not loaded while the agent still serves its other plugins (spec/console/index.md, \"Story: See each saved change reach my running agent\")", async () => {
  const scratch = scratchConsole();
  const brokenName = "console-broken";
  mkdirSync(join(scratch, "broken"));
  writeFileSync(join(scratch, "broken/package.json"), JSON.stringify({ name: brokenName, private: true, type: "module", exports: "./index.js" }));
  writeFileSync(join(scratch, "broken/index.js"), "export default {");
  symlinkSync("../broken", join(scratch, "node_modules", brokenName));
  const launch = join(scratch, "launch.json");
  const document = JSON.parse(readFileSync(launch, "utf8")) as { policy: { plugins: { load: string[] } } };
  document.policy.plugins.load = [brokenName];
  writeFileSync(launch, JSON.stringify(document));
  const port = await freePort();
  const { server } = await serveConsole({ root: pathToFileURL(`${scratch}/`), launch: pathToFileURL(launch), port });
  const hmr = hmrMessages(`http://localhost:${port}/`, server.config.webSocketToken);
  try {
    const agentData = () => hmr.seen.filter((message) => message.event === "eliza:agent").map((message) => message.data as { type: string; name?: string; loadCause?: string; plugins?: string[] });
    await expect.poll(() => agentData().some((data) => data.type === "notLoaded"), { interval: 100, timeout: 120_000 }).toBe(true);
    const up = agentData().find((data) => data.type === "agentUp");
    const notLoaded = agentData().find((data) => data.type === "notLoaded");
    expect(up?.plugins).toEqual([fixtureName]);
    expect(notLoaded).toMatchObject({ type: "notLoaded", name: brokenName, loadCause: "ImportFailed" });
    expect(agentData().some((data) => data.type === "agentExited")).toBe(false);
  } finally {
    hmr.close();
    await server.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 300_000);
