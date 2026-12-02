// spec/cloud/billing/checkout.md, "Story: Subscribe once, whichever screen or payer finishes it"
import { deploymentLayer, parseProfile } from "@elizaos/cloud";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import type { Driver, Options } from "../../gen/cloud__billing__checkout.conformance.ts";
import type { Checkout, Event } from "../../gen/cloud__billing__checkout.ts";
import { checkoutAt, loadCheckout, stepCheckout } from "../../src/billing/checkout.vibe";
import { wirePlanKey } from "../../src/billing/plans.vibe";
import { reconcileSubscription } from "../../src/billing/subscriptions.vibe";
import { startFakeServer, stripePrice, type FakeRequest } from "../support/fakes.ts";
import { ledger, within, type Settled } from "../support/ledger.ts";
import { catalogPrices, secrets, testProfile } from "../support/profile.ts";
import { tracedOwner } from "../support/traced-owner.auth.ts";

type View = { readonly phase: "NotStarted"; readonly now: number } | Checkout;
type Payment = { readonly customer: string; readonly subscription: string; readonly price: (typeof catalogPrices)[number] };

const sender = Schema.decodeUnknownSync(Schema.Struct({ agentId: Schema.String, actorId: Schema.String, connector: Schema.String }));
const cloud = ledger();
const organizationId = "org1";
const customerId = "cus1";
let commandId: string | undefined;
let now = 0;
let payment: Payment | undefined;

function stripe(request: FakeRequest) {
  const observed = payment;
  if (observed === undefined || request.headers.authorization !== "Bearer sk_test_fake") return undefined;
  const { customer, subscription, price } = observed;
  if (request.path === "/v1/subscriptions" && request.query.get("customer") === customer && request.query.get("price") === price.priceId) {
    return { status: 200, body: { object: "list", has_more: false, data: [{
      id: subscription, object: "subscription", customer, livemode: false, created: 0, status: "active", cancel_at_period_end: false,
      items: { object: "list", has_more: false, data: [{ quantity: 1, price: stripePrice(price), current_period_start: 0, current_period_end: 2_592_000 }] },
    }] } };
  }
  if (request.path === `/v1/prices/${price.priceId}`) {
    return { status: 200, body: { ...stripePrice(price), product: { id: price.productId, active: true, livemode: false } } };
  }
  return undefined;
}

const server = await startFakeServer();
server.mount("/stripe/", stripe);
const profile = await Effect.runPromise(parseProfile(testProfile(server.url)));
const deployment = deploymentLayer(profile, "staging").pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(secrets))));

function result<A>(operation: string, settled: Settled<A>): A {
  if (settled.kind === "done") return settled.value;
  throw new Error(`${operation} failed with ${settled.tag}`, { cause: settled.error });
}

async function observeCheckout() {
  const id = commandId;
  return id === undefined ? undefined : result("reading the checkout", await cloud.run(within((tx) => loadCheckout(tx, id, false))))?.state;
}

function view(state: Checkout): View {
  return state.phase === "NotStarted" ? { phase: "NotStarted", now: state.receipt.session.now } : state;
}

export const driver: Driver<View> & AsyncDisposable = {
  async reset() {
    commandId = undefined;
    now = 0;
    payment = undefined;
    await cloud.reset([organizationId]);
  },
  async dispatch(_key, event: Event, by) {
    if (event.type === "elapse") {
      now += event.elapsed;
      return "accepted";
    }
    const state = await observeCheckout();
    const actor = tracedOwner(sender(by));
    const id = commandId ?? (event.type === "start" ? event.commandId : "unstarted");
    const started = event.type === "start" && state === undefined ? event : undefined;
    const fixed = started === undefined ? undefined : {
      organization_id: organizationId, user_id: actor.actorId, idempotency_key: id, digest: started.digest, created_at: now,
    };
    if (event.type === "observePaid" && state !== undefined) {
      const price = wirePlanKey(state.planKey) === "plus_monthly" ? catalogPrices[0] : catalogPrices[1];
      payment = { customer: customerId, subscription: event.subscriptionId, price };
    }
    const settled = await cloud.run(within((tx) => Effect.provide(Effect.gen(function* () {
      if (started?.sub.customer.tag === "PinnedCustomer") {
        const customer = started.sub.customer.customerId;
        yield* tx.query("INSERT INTO cloud_checkout_customers (organization_id, customer_id) VALUES ($1, $2)", [organizationId, customer]);
        yield* reconcileSubscription(tx, organizationId, {
          customerId: customer, subscriptionId: null, plan: "free", status: "none",
          startsAt: 0, endsAt: 0, cancelAtPeriodEnd: false, latestInvoice: "PeriodInvoiceOpen",
        }, now);
      }
      return yield* stepCheckout(tx, organizationId, id, { event, by: actor, now }, fixed);
    }), deployment)));
    payment = undefined;
    if (settled.kind === "failed" && settled.tag === "Rejected") return "refused";
    commandId = result("applying a checkout event", settled).commandId;
    return "accepted";
  },
  async observe() {
    const state = await observeCheckout();
    return state === undefined ? { phase: "NotStarted", now } : view(checkoutAt(state, now));
  },
  async [Symbol.asyncDispose]() {
    await Promise.all([cloud.dispose(), server.close()]);
  },
};

export const options: Options<View> = { keys: ["a"], view };
