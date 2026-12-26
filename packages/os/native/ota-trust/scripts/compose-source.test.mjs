// spec/os/appUpdate/admission.md, "Story: Install an app update only when every authority allows it"
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareTrustSourceNames, composeTrustSource } from "./compose-source.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

test("isolates hosts and source revisions, preserves source, and rejects tampered cache", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ota-compose-"));
  try {
    const sharedSource = path.join(root, "shared"),
      testDirectory = path.join(root, "tests"),
      cacheDirectory = path.join(root, "cache");
    fs.mkdirSync(sharedSource);
    fs.mkdirSync(testDirectory);
    fs.writeFileSync(path.join(sharedSource, "go.mod"), "module fixture\n");
    fs.writeFileSync(
      path.join(testDirectory, "consumer_test.go"),
      "package fixture\n",
    );
    const hostPolicy = {
      schema: 2,
      product: "host-one",
      package: "org.fixture.one",
      cohortDomain: "fixture",
      runtimeInventoryHeader: "fixture-v1",
      runtimeExcludedAgentDirectories: ["models"],
    };
    const options = { sharedSource, testDirectory, cacheDirectory, hostPolicy };
    const one = composeTrustSource(options);
    assert.deepEqual(composeTrustSource(options), one);
    assert.equal(
      fs.readFileSync(path.join(one.source, "consumer_test.go"), "utf8"),
      "package fixture\n",
    );
    assert.equal(
      JSON.parse(Buffer.from(one.ldflags.split("=").at(-1), "base64url"))
        .product,
      "host-one",
    );
    assert.notEqual(
      composeTrustSource({
        ...options,
        hostPolicy: { ...hostPolicy, product: "host-two" },
      }).source,
      one.source,
    );
    const nodeHostPolicy = {
      schema: 3,
      product: hostPolicy.product,
      package: hostPolicy.package,
      cohortDomain: hostPolicy.cohortDomain,
    };
    const node = composeTrustSource({ ...options, hostPolicy: nodeHostPolicy });
    assert.notEqual(node.source, one.source);
    assert.deepEqual(
      JSON.parse(Buffer.from(node.ldflags.split("=").at(-1), "base64url")),
      nodeHostPolicy,
    );
    assert.throws(
      () => composeTrustSource({ ...options, hostPolicy: { ...hostPolicy, schema: 3 } }),
      /Invalid OTA host/,
    );
    fs.writeFileSync(path.join(sharedSource, "go.mod"), "module revision\n");
    assert.notEqual(composeTrustSource(options).source, one.source);
    fs.writeFileSync(path.join(sharedSource, "go.mod"), "module fixture\n");
    fs.writeFileSync(path.join(one.source, "go.mod"), "tampered");
    assert.throws(() => composeTrustSource(options), /inventory mismatch/);
    assert.equal(
      fs.readFileSync(path.join(sharedSource, "go.mod"), "utf8"),
      "module fixture\n",
    );
    fs.writeFileSync(path.join(one.source, "go.mod"), "module fixture\n");
    fs.symlinkSync(
      path.join(sharedSource, "go.mod"),
      path.join(one.source, "unexpected"),
    );
    assert.throws(
      () => composeTrustSource(options),
      /Unexpected OTA source entry/,
    );
    assert.throws(
      () =>
        composeTrustSource({
          ...options,
          hostPolicy: { ...hostPolicy, product: "" },
        }),
      /Invalid OTA host/,
    );
    const { runtimeExcludedAgentDirectories: _, ...schemaOne } = hostPolicy;
    for (const invalid of [
      { ...schemaOne, schema: 1 },
      { ...hostPolicy, runtimeExcludedAgentDirectories: ["../models"] },
      { ...hostPolicy, runtimeExcludedAgentDirectories: ["models", "models"] },
      { ...hostPolicy, runtimeExcludedAgentDirectories: "models" },
    ])
      assert.throws(
        () => composeTrustSource({ ...options, hostPolicy: invalid }),
        /Invalid OTA host/,
      );
    fs.writeFileSync(path.join(sharedSource, "consumer_test.go"), "existing");
    assert.throws(() => composeTrustSource(options), /colliding/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("orders collator-equal source names by exact name, not listing order", () => {
  const tied = ["K\u00e9.go", "Ke\u0301.go", "\u212a\u00e9.go", "\u212ae\u0301.go"];
  for (const left of tied)
    for (const right of tied) assert.equal(left.localeCompare(right), 0);
  const expected = ["A.go", "Ke\u0301.go", "K\u00e9.go", "\u212ae\u0301.go", "\u212a\u00e9.go", "Z.go"];
  const permutations = (items) => items.length < 2 ? [[...items]]
    : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
  const orders = permutations([...tied, "A.go", "Z.go"]);
  assert.equal(orders.length, 720);
  for (const order of orders) {
    const sorted = [...order].sort(compareTrustSourceNames);
    assert.deepEqual(sorted, expected);
    assert.deepEqual(sorted.slice(0, 2), expected.slice(0, 2));
    assert.deepEqual(sorted.slice(0, 5), expected.slice(0, 5));
  }
  assert.ok(compareTrustSourceNames("apple.go", "Banana.go") < 0);
  assert.ok(compareTrustSourceNames("Banana.go", "apple.go") > 0);
  assert.ok(compareTrustSourceNames("K", "\u212a") < 0);
  assert.ok(compareTrustSourceNames("\u212a", "K") > 0);
  assert.equal(compareTrustSourceNames("go.mod", "go.mod"), 0);
});

test("composes the same cache source for collator-equal names created in opposite orders", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ota-compose-order-"));
  try {
    const names = ["K\u00e9.go", "\u212a\u00e9.go"];
    const hostPolicy = {
      schema: 3,
      product: "host-one",
      package: "org.fixture.one",
      cohortDomain: "fixture",
    };
    const compose = (label, ordered) => {
      const sharedSource = path.join(root, label);
      fs.mkdirSync(sharedSource);
      fs.writeFileSync(path.join(sharedSource, "go.mod"), "module fixture\n");
      for (const name of ordered)
        fs.writeFileSync(path.join(sharedSource, name), `package fixture // ${name}\n`);
      return composeTrustSource({
        sharedSource,
        cacheDirectory: path.join(root, `${label}-cache`),
        hostPolicy,
      });
    };
    const forward = compose("forward", names);
    const reverse = compose("reverse", [...names].reverse());
    assert.equal(path.basename(forward.source), path.basename(reverse.source));
    for (const name of names)
      assert.equal(
        fs.readFileSync(path.join(forward.source, name), "utf8"),
        `package fixture // ${name}\n`,
      );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
