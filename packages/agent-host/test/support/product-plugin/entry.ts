// spec/agent/plugins/bundle.md, "A consumer entry ships only as a named package's code inside the source root, and passes the same load smoke as the generated entry"; spec/agent/plugins/bundle.md, "An excluded package never ships"; spec/agent/plugins/bundle.md, "A bundle is built only when every listed plugin and the product plugin ship as packages and the load smoke loaded them"
import { Layer } from "effect";
import { runAgentCli } from "../../../src/cli.vibe";
import { FixtureSocket, hostedFixtureModule, hostedFixtureName } from "hosted-fixture";
import { productPlugin } from "./index.ts";
import { legacyCharsets } from "./legacy-charsets.ts";

if (process.argv[2] === "smoke") {
  const state = process.argv[4];
  if (process.env.ELIZA_BUNDLE_BUILDER_FIXTURE !== undefined) throw new Error("Bundle smoke inherited the builder fixture marker.");
  if (!state || process.env.HOME !== state || process.env.TMPDIR !== state) throw new Error("Bundle smoke did not use its scratch state directory.");
}

await legacyCharsets();

runAgentCli({
  bundled: [{ packageName: productPlugin.name, plugin: productPlugin }, { packageName: hostedFixtureName, plugin: undefined }],
  productPlugin: productPlugin.name,
  hostModules: new Map([[hostedFixtureName, hostedFixtureModule]]),
  hostServices: (host) => Layer.succeed(FixtureSocket, { path: host.environment.FIXTURE_SOCKET ?? "SOCKET" }),
});
