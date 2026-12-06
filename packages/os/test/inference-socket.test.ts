// spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone"
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import fsp from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { exchange, floatsFromBase64, floatsToBase64, HostUnreachable } from "../src/inference/socket.ts";

function findCppCompiler(): string {
  for (const candidate of ["c++", "g++", "clang++"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  throw new Error("No C++17 compiler (c++, g++, clang++) found in PATH");
}

function javaBin(tool: "javac" | "java"): string {
  return process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", tool) : tool;
}

describe('on-device inference socket framing and base64 float decoding (spec/os/agentService/inference.md, "Story: Embed, speak and transcribe on my phone through my app alone")', () => {
  it("round-trips valid Float32Array samples and rejects non-canonical or malformed base64 payloads", () => {
    const samples = new Float32Array([0.25, -0.5, 1.5]);
    const encoded = floatsToBase64(samples);
    expect(Array.from(floatsFromBase64(encoded) ?? [])).toEqual([0.25, -0.5, 1.5]);
    expect(floatsFromBase64("AAAAA=")).toBeUndefined();
    expect(floatsFromBase64("AAAAAA=")).toBeUndefined();
    expect(floatsFromBase64("AAAAAA")).toBeUndefined();
    expect(floatsFromBase64("AAAAAB==")).toBeUndefined();
    expect(floatsFromBase64("")).toBeUndefined();
  });

  it("rejects response frames exceeding the 16 MiB inference frame limit immediately on the header", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-infer-sock-"));
    const sockPath = path.join(dir, "host.sock");
    const server = createServer((socket) => {
      socket.once("data", () => {
        const oversizedHead = Buffer.alloc(4);
        oversizedHead.writeInt32BE(16 * 1024 * 1024 + 1, 0);
        socket.end(oversizedHead);
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    try {
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(HostUnreachable);
      await expect(exchange(sockPath, { op: "capabilities" })).rejects.toThrow(/oversized frame/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("accepts a well-formed JSON frame over a local socket", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-infer-ok-"));
    const sockPath = path.join(dir, "host.sock");
    const server = createServer((socket) => {
      socket.once("data", () => {
        const body = Buffer.from(JSON.stringify({ ok: true, synthesis: true, transcription: false }), "utf8");
        const head = Buffer.alloc(4);
        head.writeInt32BE(body.length, 0);
        socket.end(Buffer.concat([head, body]));
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
    try {
      const answer = await exchange(sockPath, { op: "capabilities" });
      expect(answer).toEqual({ ok: true, synthesis: true, transcription: false });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("selects heterogeneous big cores without oversubscription and restores cpuset-safe affinity in big-core-affinity.h", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-big-core-cpp-"));
    const jniDir = path.resolve(import.meta.dirname, "../android/local-inference/src/main/elizavoice-jni");
    const sysfsRoot = path.join(dir, "sysfs-cpu");
    const driverCpp = path.join(dir, "driver.cpp");
    const binary = path.join(dir, "driver");
    const tensorG4Freqs = [
      "1950000\n",
      "1950000\n",
      "1950000\n",
      "1950000\n",
      "2600000\n",
      "2600000\n",
      "2600000\n",
      "3100000\n",
      "not-a-number\n",
      "-5\n",
    ];
    try {
      for (const [cpu, content] of tensorG4Freqs.entries()) {
        const freqDir = path.join(sysfsRoot, `cpu${cpu}`, "cpufreq");
        await fsp.mkdir(freqDir, { recursive: true });
        await fsp.writeFile(path.join(freqDir, "cpuinfo_max_freq"), content, "utf8");
      }
      const source = [
        '#include "big-core-affinity.h"',
        "#include <cassert>",
        "#include <iostream>",
        "#include <limits>",
        "#include <vector>",
        "",
        "using namespace eliza_affinity;",
        "",
        "struct FakeOps {",
        "  std::vector<int> initial_allowed;",
        "  int configured = 8;",
        "  bool fail_saved_restore = false;",
        "  std::vector<std::vector<int>>* calls = nullptr;",
        "  bool get_allowed(std::vector<int>& out) const {",
        "    out = initial_allowed;",
        "    return !out.empty();",
        "  }",
        "  bool set_allowed(const std::vector<int>& cpus) const {",
        "    calls->push_back(cpus);",
        "    if (fail_saved_restore && cpus == initial_allowed) return false;",
        "    return true;",
        "  }",
        "  int configured_cpus() const { return configured; }",
        "};",
        "",
        "int main(int argc, char** argv) {",
        "  assert(argc == 2);",
        "  assert(llm_decode_thread_budget(0) == 4);",
        "  assert(llm_decode_thread_budget(2) == 2);",
        "  assert(llm_decode_thread_budget(8) == 4);",
        "  assert(llm_batch_thread_budget(0) == 4);",
        "  assert(llm_batch_thread_budget(8) == 8);",
        "  assert(llm_batch_thread_budget(16) == 8);",
        "  assert(env_pin_big_cores_enabled(nullptr));",
        '  assert(env_pin_big_cores_enabled(""));',
        '  assert(env_pin_big_cores_enabled("1"));',
        '  assert(env_pin_big_cores_enabled("true"));',
        '  assert(!env_pin_big_cores_enabled("0"));',
        '  assert(!env_pin_big_cores_enabled("false"));',
        '  assert(!env_pin_big_cores_enabled("OFF"));',
        '  assert(!env_pin_big_cores_enabled(" no "));',
        '  assert(parse_cpu_freq_khz("3100000\\n") == 3100000L);',
        '  assert(parse_cpu_freq_khz(" 2600000 ") == 2600000L);',
        '  assert(parse_cpu_freq_khz("") == 0);',
        '  assert(parse_cpu_freq_khz("fast") == 0);',
        '  assert(parse_cpu_freq_khz("-5") == 0);',
        '  assert(parse_cpu_freq_khz("0") == 0);',
        '  assert(parse_cpu_freq_khz("2600abc") == 0);',
        '  assert(parse_cpu_freq_khz("999999999999999999999999999") == 0);',
        "",
        "  const std::vector<CpuFreq> sysfs_g4 = read_sysfs_cpu_freqs(argv[1]);",
        "  assert(sysfs_g4.size() == 8);",
        "  const std::vector<int> expected_g4 = {4, 5, 6, 7};",
        "  assert(select_big_cpus(sysfs_g4, 4) == expected_g4);",
        "  assert(select_big_cpus(sysfs_g4, 8).empty());",
        "",
        "  const std::vector<CpuFreq> tensor_g3 = {",
        "    {0, 1704000}, {1, 1704000}, {2, 1704000}, {3, 1704000},",
        "    {4, 2367000}, {5, 2367000}, {6, 2367000}, {7, 2367000}, {8, 2914000}",
        "  };",
        "  const std::vector<int> expected_g3 = {4, 5, 6, 7, 8};",
        "  assert(select_big_cpus(tensor_g3, 4) == expected_g3);",
        "",
        "  const std::vector<CpuFreq> two_big = {",
        "    {0, 1800000}, {1, 1800000}, {2, 1800000}, {3, 1800000},",
        "    {4, 1800000}, {5, 1800000}, {6, 3000000}, {7, 3000000}",
        "  };",
        "  assert(select_big_cpus(two_big, 4).empty());",
        "  const std::vector<int> expected_two_big = {6, 7};",
        "  assert(select_big_cpus(two_big, 2) == expected_two_big);",
        "",
        "  const std::vector<CpuFreq> homogeneous = {",
        "    {0, 2800000}, {1, 2800000}, {2, 2800000}, {3, 2800000}",
        "  };",
        "  assert(select_big_cpus(homogeneous, 4).empty());",
        "  assert(select_big_cpus({}, 4).empty());",
        "",
        "  const long huge = std::numeric_limits<long>::max();",
        "  const std::vector<CpuFreq> overflow_guard = {{0, huge / 2}, {1, huge / 2}, {2, huge}, {3, huge}};",
        "  const std::vector<int> expected_huge = {2, 3};",
        "  assert(select_big_cpus(overflow_guard, 2) == expected_huge);",
        "",
        "  assert(filter_allowed_big_cpus(expected_g4, {0, 1, 2, 3, 4, 5, 6, 7}, 4) == expected_g4);",
        "  assert(filter_allowed_big_cpus(expected_g4, {0, 1, 2, 3}, 4).empty());",
        "  assert(filter_allowed_big_cpus(expected_g4, {0, 1, 2, 3, 4, 5}, 4).empty());",
        "  assert(filter_allowed_big_cpus(expected_g4, {4, 5, 6, 7}, 4).empty());",
        "",
        "  std::vector<std::vector<int>> calls;",
        "  {",
        "    BasicBigCoreAffinityScope<FakeOps> scope(sysfs_g4, 4, true, FakeOps{{0, 1, 2, 3, 4, 5, 6, 7}, 8, false, &calls});",
        "    assert(scope.active());",
        "    assert(calls.size() == 1);",
        "    assert(calls[0] == expected_g4);",
        "  }",
        "  assert(calls.size() == 2);",
        "  const std::vector<int> all8 = {0, 1, 2, 3, 4, 5, 6, 7};",
        "  assert(calls[1] == all8);",
        "",
        "  calls.clear();",
        "  const std::vector<int> saved_subset = {0, 2, 4, 5, 6, 7};",
        "  {",
        "    BasicBigCoreAffinityScope<FakeOps> scope(sysfs_g4, 4, true, FakeOps{saved_subset, 8, false, &calls});",
        "    assert(scope.active());",
        "    assert(calls.size() == 1);",
        "    assert(calls[0] == expected_g4);",
        "  }",
        "  assert(calls.size() == 2);",
        "  assert(calls[1] == saved_subset);",
        "",
        "  calls.clear();",
        "  {",
        "    BasicBigCoreAffinityScope<FakeOps> scope(sysfs_g4, 4, true, FakeOps{saved_subset, 8, true, &calls});",
        "    assert(scope.active());",
        "  }",
        "  assert(calls.size() == 3);",
        "  assert(calls[1] == saved_subset);",
        "  assert(calls[2] == all8);",
        "",
        "  calls.clear();",
        "  {",
        "    BasicBigCoreAffinityScope<FakeOps> disabled(sysfs_g4, 4, false, FakeOps{all8, 8, false, &calls});",
        "    BasicBigCoreAffinityScope<FakeOps> bg_cpuset(sysfs_g4, 4, true, FakeOps{{0, 1, 2, 3}, 8, false, &calls});",
        "    BasicBigCoreAffinityScope<FakeOps> oversub(two_big, 4, true, FakeOps{all8, 8, false, &calls});",
        "    BasicBigCoreAffinityScope<FakeOps> pinned(sysfs_g4, 4, true, FakeOps{expected_g4, 8, false, &calls});",
        "    assert(!disabled.active());",
        "    assert(!bg_cpuset.active());",
        "    assert(!oversub.active());",
        "    assert(!pinned.active());",
        "  }",
        "  assert(calls.empty());",
        '  std::cout << "BIG_CORE_AFFINITY_OK" << std::endl;',
        "  return 0;",
        "}",
        "",
      ].join("\n");
      await fsp.writeFile(driverCpp, source, "utf8");
      const compiler = findCppCompiler();
      execFileSync(compiler, ["-std=c++17", "-Wall", "-Wextra", "-Werror", `-I${jniDir}`, driverCpp, "-o", binary], {
        encoding: "utf8",
      });
      const output = execFileSync(binary, [sysfsRoot], { encoding: "utf8" }).trim();
      expect(output).toBe("BIG_CORE_AFFINITY_OK");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("selects big-core speech thread counts in SpeechCores.java for Tensor G4 and overflow-safe frequencies", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "eliza-speech-cores-java-"));
    const speechCoresJava = path.resolve(
      import.meta.dirname,
      "../android/local-inference/src/main/java/ai/eliza/voice/SpeechCores.java",
    );
    const runnerJava = path.join(dir, "SpeechCoresCheck.java");
    try {
      const source = [
        "package ai.eliza.voice;",
        "",
        "public final class SpeechCoresCheck {",
        "  private static void check(int actual, int expected, String label) {",
        '    if (actual != expected) throw new AssertionError(label + ": " + actual + " != " + expected);',
        "  }",
        "  public static void main(String[] args) {",
        '    check(SpeechCores.threads(new long[] {1950000, 1950000, 1950000, 1950000, 2600000, 2600000, 2600000, 3100000}, 8), 4, "tensorG4");',
        '    check(SpeechCores.threads(new long[] {1704000, 1704000, 1704000, 1704000, 2367000, 2367000, 2367000, 2367000, 2914000}, 9), 5, "tensorG3");',
        '    check(SpeechCores.threads(new long[] {1800000, 1800000, 1800000, 1800000, 1800000, 1800000, 3000000, 3000000}, 8), 2, "twoBig");',
        '    check(SpeechCores.threads(new long[] {Long.MAX_VALUE / 2, Long.MAX_VALUE / 2, Long.MAX_VALUE, Long.MAX_VALUE}, 4), 2, "overflow");',
        '    check(SpeechCores.threads(new long[0], 8), 4, "fallback8");',
        '    check(SpeechCores.threads(new long[0], 1), 2, "fallback1");',
        "    int host = SpeechCores.threads();",
        '    if (host < SpeechCores.MIN_THREADS || host > SpeechCores.MAX_THREADS) throw new AssertionError("host=" + host);',
        '    System.out.println("SPEECH_CORES_OK");',
        "  }",
        "}",
        "",
      ].join("\n");
      await fsp.writeFile(runnerJava, source, "utf8");
      execFileSync(javaBin("javac"), ["-d", dir, speechCoresJava, runnerJava], { encoding: "utf8" });
      const output = execFileSync(javaBin("java"), ["-cp", dir, "ai.eliza.voice.SpeechCoresCheck"], {
        encoding: "utf8",
      }).trim();
      expect(output).toBe("SPEECH_CORES_OK");
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
