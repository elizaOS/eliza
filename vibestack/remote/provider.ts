// Where a worktree's box comes from. A provider answers one question: which
// reachable machine serves this worktree. Everything after the SSH endpoint
// (bootstrap, repository, worktree, setup, limits) is box.ts and the same for all.
import { boatProvider } from "./boat.ts";
import { readState, writeState, type MachineConfig, type PoolBox, type ProviderConfig, type RepoMarker } from "./machine.ts";
import { sshControl, sshRun, type Box, type Provider } from "./ssh.ts";

interface Assignment { box: string }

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
    return code === 0 ? Number(stdout.toString().trim()) * 1024 : -1;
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
  const plain = (value: string | undefined) => (value ?? "").replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\^@-\^_\u007f-\^_]/gu, "").trim().toLowerCase();
  const wanted = plain(marker?.provider) || plain(machine.defaultProvider);
  const requested = plain(marker?.provider) ? marker?.provider : machine.defaultProvider;
  const exactName = requested !== undefined && Object.hasOwn(machine.providers, requested) ? requested : undefined;
  const name = exactName ?? Object.keys(machine.providers).find((candidate) => plain(candidate) === wanted) ?? (wanted ? undefined : Object.keys(machine.providers)[0]);
  const config = name ? machine.providers[name] : undefined;
  if (!name || !config) throw new Error("no remote provider is configured; run `vibestack-remote add boat` or `vibestack-remote add ssh <host>`");
  return config.kind === "boat" ? boatProvider(name, config) : poolProvider(name, config);
}
