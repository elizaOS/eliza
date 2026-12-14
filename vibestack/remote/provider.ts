// Where a worktree's box comes from. A provider answers one question: which
// reachable machine serves this worktree. Everything after the SSH endpoint
// (bootstrap, repository, worktree, setup, limits) is box.ts and the same for all.
import { boatProvider } from "./boat.ts";
import { readState, writeState, type MachineConfig, type PoolBox, type ProviderConfig, type RepoMarker } from "./machine.ts";
import { sshControl, sshRun, type Box, type Provider } from "./ssh.ts";

interface Assignment { box: string }

/** The `MemAvailable` figure (in KiB) a box reported, in bytes, or -1 when it reported nothing readable. */
export function freeMemoryBytes(reported: string): number {
  const kib = Number(reported.trim());
  return reported.trim() !== "" && Number.isFinite(kib) && kib >= 0 ? kib * 1024 : -1;
}

function poolProvider(name: string, config: Extract<ProviderConfig, { kind: "ssh" }>): Provider {
  const targetOf = (box: PoolBox): Box => ({
    name: box.name,
    ssh: { host: box.host, port: box.port ?? null, user: box.user ?? null, identityFile: box.identityFile ?? null, hostKeyAlias: null, knownHostsFile: box.knownHostsFile ?? null },
  });
  const byName = (boxName: string) => {
    const box = config.boxes.find((candidate) => candidate.name === boxName);
    if (!box) throw new Error(`provider ${name} has no box named ${boxName}`);
    return targetOf(box);
  };
  const freeMemory = async (box: Box) => {
    const { code, stdout } = await sshRun(box.ssh, "awk '/MemAvailable/ {print $2}' /proc/meminfo", { timeoutMs: 15_000 });
    return code === 0 ? freeMemoryBytes(stdout.toString()) : -1;
  };
  return {
    name,
    async acquire(want) {
      if (config.boxes.length === 0) throw new Error(`provider ${name} lists no boxes; add one with \`vibestack-remote add ssh <host>\``);
      if (want.pinned) return byName(want.pinned);
      const assigned = readState<Assignment>("assign", want.worktree.key);
      if (assigned && config.boxes.some((box) => box.name === assigned.box)) return byName(assigned.box);
      // Stick each worktree to one box so its node_modules and caches stay warm.
      const boxes = config.boxes.map(targetOf);
      const free = boxes.length === 1 ? [0] : await Promise.all(boxes.map(freeMemory));
      const best = boxes[free.indexOf(Math.max(...free))] ?? boxes[0]!;
      writeState("assign", want.worktree.key, { box: best.name } satisfies Assignment);
      return best;
    },
    async existing(want) { return { kind: "box", box: await this.acquire(want) }; },
    async recover(_want, failed) {
      await sshControl(failed.ssh, "exit");
      return failed;
    },
    async keepAlive() { /* always on */ },
    stayOn: () => null,
    async list() {
      return Promise.all(config.boxes.map(async (box) => {
        const target = targetOf(box);
        const free = await freeMemory(target);
        return { name: box.name, state: free >= 0 ? "reachable" : "unreachable", detail: box.host };
      }));
    },
    stop: () => Promise.reject(new Error("ssh boxes are always on; stop them with your hosting provider")),
    destroy: () => Promise.reject(new Error("ssh boxes are not created by vibestack; remove them from ~/.config/vibestack/remote.json")),
    images: null,
  };
}

export function providerFor(machine: MachineConfig, marker: RepoMarker | null): Provider {
  const name = marker?.provider || machine.defaultProvider || Object.keys(machine.providers)[0];
  const config = name ? machine.providers[name] : undefined;
  if (!name || !config) throw new Error("no remote provider is configured; run `vibestack-remote add boat` or `vibestack-remote add ssh <host>`");
  return config.kind === "boat" ? boatProvider(name, config) : poolProvider(name, config);
}
