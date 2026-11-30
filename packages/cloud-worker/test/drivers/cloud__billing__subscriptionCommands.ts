// spec/cloud/billing/subscriptionCommands.md, "Story: Review a plan change before I confirm it"; spec/cloud/billing/subscriptionCommands.md, "Story: Change or cancel my plan without paying twice"; spec/cloud/billing/subscriptionCommands.md, "Story: See my commands"
import type { Driver, Options } from "../../gen/cloud__billing__subscriptionCommands.conformance.ts";
import type { Command, Event } from "../../gen/cloud__billing__subscriptionCommands.ts";
import type { SessionOwner } from "../../gen/core__sessions.ts";
import { planCommandRows, planCommandStatusAt } from "../../src/billing/plan-command-state.vibe";
import { loadRow, stepRow } from "../../src/store/rows.vibe";
import { identityDriverLedger, within } from "../support/ledger.ts";

const cloud = identityDriverLedger();
const keys = ["a"];
const organization = (key: string) => `org-${key}`;
const commandId = (key: string) => `subcmd-${key}`;

function kindColumn(kind: Command["kind"]): "cancel" | "undo" | "upgrade" | "downgrade" {
  switch (kind) {
    case "CancelCommand": return "cancel";
    case "UndoCommand": return "undo";
    case "UpgradeCommand": return "upgrade";
    case "DowngradeCommand": return "downgrade";
    case "CheckoutCommand": return "upgrade";
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

async function dispatch(key: string, event: Event, sender?: unknown): Promise<"accepted" | "refused"> {
  const by = sender as SessionOwner;
  return cloud.dispatch(
    key,
    within((tx) => stepRow(tx, planCommandRows, commandId(key), { event, by, now: 0 }, (state) => {
      const expected = Math.max(1, state.expectedRevision);
      return {
        organization_id: organization(key),
        kind: kindColumn(state.kind),
        status: planCommandStatusAt(state, 0),
        expected_revision: expected,
        result_revision: state.resultRevision > 0 ? Math.max(state.resultRevision, expected) : null,
        created_at: state.createdAt,
        updated_at: 0,
      };
    })),
    (value) => value.out.out,
  );
}

async function observe(key: string): Promise<Command> {
  const done = await cloud.run(within((tx) => loadRow(tx, planCommandRows, commandId(key), false)));
  if (done.kind === "failed") throw new Error(`reading the subscription command failed with ${done.tag}`, { cause: done.error });
  return done.value.state;
}

export const driver: Driver & AsyncDisposable = {
  reset: async () => {
    await cloud.reset(keys.map(organization));
    await cloud.sql("TRUNCATE subscription_commands");
  },
  dispatch,
  observe,
  observeOutput: cloud.observeOutput,
  [Symbol.asyncDispose]: () => cloud.dispose(),
};

export const options: Options = { keys, walks: 20, steps: 25 };
