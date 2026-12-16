// spec/core/anonymousIdentity.md, "Story: Construct anonymous agents with distinct generated names"; spec/core/anonymousIdentity.md, "Only anonymous construction advances the shared name counter"
import type { Driver, Options } from "../../gen/core__anonymousIdentity.conformance.ts";
import type { NamingState } from "../../gen/core__anonymousIdentity.ts";
import { AgentRuntime } from "../../src/runtime.vibe";

interface Observed {
  readonly anonymousDelta: number;
  readonly explicitCount: number;
}

const ANON_PREFIX = "Agent-";

let baseOrdinal: number | undefined;
let lastAnonymousOrdinal = 0;
let explicitCount = 0;

function parseOrdinal(name: string | undefined): number {
  if (!name || !name.startsWith(ANON_PREFIX)) {
    throw new Error(`expected generated anonymous name starting with "${ANON_PREFIX}", got ${JSON.stringify(name)}`);
  }
  const value = Number(name.slice(ANON_PREFIX.length));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid anonymous ordinal in ${JSON.stringify(name)}`);
  }
  return value;
}

export const driver: Driver<Observed> = {
  reset() {
    baseOrdinal = undefined;
    lastAnonymousOrdinal = 0;
    explicitCount = 0;
  },
  dispatch(_key, event) {
    if (event.type === "constructAnonymous") {
      const runtime = new AgentRuntime({});
      const ordinal = parseOrdinal(runtime.character.name);
      if (baseOrdinal === undefined) baseOrdinal = ordinal - 1;
      lastAnonymousOrdinal = ordinal - baseOrdinal;
      return "accepted";
    }
    const runtime = new AgentRuntime({ character: { name: `Explicit-${explicitCount + 1}`, bio: ["test"] } });
    if (runtime.character.name !== `Explicit-${explicitCount + 1}`) {
      throw new Error(`explicit character name altered to ${runtime.character.name}`);
    }
    explicitCount += 1;
    return "accepted";
  },
  observe() {
    return {
      anonymousDelta: lastAnonymousOrdinal,
      explicitCount,
    };
  },
};

export const options: Options<Observed> = {
  keys: ["a"],
  view: (state: NamingState) => ({
    anonymousDelta: state.anonymousCount,
    explicitCount: state.explicitCount,
  }),
};
