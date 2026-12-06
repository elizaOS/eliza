// spec/files/scan/links.md, "Story: Review links in my scanned text and open the one I choose"; spec/files/scan/links.md, "An explicit click rechecks ownership and a late result cannot update edited text"
import { Effect, type Fiber } from "effect";
import type { Driver, Options } from "../../gen/files__scan__links.conformance.ts";
import type { Event, ScanLinkReview } from "../../gen/files__scan__links.ts";
import { scanLinkReview, type ScanLinkView } from "../../src/documents/scan-links.vibe";
import { createEntityPool, defaultKeys, drainEntityFiber, forkTracked, run, waitGateOrDone } from "./_files-harness.ts";

type Review = Effect.Success<ReturnType<typeof scanLinkReview>>;

interface Entity {
  readonly review: Review;
  active: boolean;
  generation: number;
  flight: number;
  release: ((opened: boolean) => void) | undefined;
  onPause: (() => void) | undefined;
  fiber: Fiber.Fiber<ScanLinkView> | undefined;
  done: Promise<ScanLinkView | undefined>;
}

async function createEntity(): Promise<Entity> {
  const holder: { entity?: Entity } = {};
  const review = await run(
    scanLinkReview(
      () => Effect.promise(() => new Promise<boolean>((resolve) => {
        const entity = holder.entity!;
        entity.release = resolve;
        const notify = entity.onPause;
        entity.onPause = undefined;
        notify?.();
      })),
      () => holder.entity!.active,
      "https://example.com",
    ),
  );
  const entity: Entity = {
    review,
    active: true,
    generation: 1,
    flight: 0,
    release: undefined,
    onPause: undefined,
    fiber: undefined,
    done: Promise.resolve(undefined),
  };
  holder.entity = entity;
  return entity;
}

async function drain(entity: Entity): Promise<void> {
  const release = entity.release;
  entity.release = undefined;
  release?.(false);
  await drainEntityFiber(entity);
}

const pool = createEntityPool(createEntity, drain);

async function send(key: string, event: Event): Promise<"accepted" | "refused"> {
  const entity = await pool.get(key);
  switch (event.type) {
    case "refreshLinks": {
      await run(entity.review.update("https://example.com"));
      entity.generation += 1;
      return "accepted";
    }
    case "openNativeScanLink": {
      if (entity.flight !== 0) return "refused";
      const urls = (await run(entity.review.view())).urls;
      const target = event.exactAddress ? (urls[0] ?? "https://example.com/") : "https://not-in-list.example/";
      if (event.exactAddress && urls.length === 0) {
        return "refused";
      }
      entity.active = event.active;
      const tracked = forkTracked(entity.review.open(target));
      entity.done = tracked.done;
      entity.fiber = tracked.fiber;
      const outcome = await waitGateOrDone(() => entity.release !== undefined, (fn) => { entity.onPause = fn; }, entity.done);
      if (outcome !== "paused") return "refused";
      entity.flight = entity.generation;
      return "accepted";
    }
    case "finishNativeScanLink": {
      if (event.token <= 0 || event.token !== entity.flight || entity.release === undefined) return "refused";
      entity.active = event.active;
      const release = entity.release;
      entity.release = undefined;
      release(event.opened);
      await entity.done;
      entity.flight = 0;
      return "accepted";
    }
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export const driver: Driver<ScanLinkReview> & { [Symbol.asyncDispose](): Promise<void> } = pool.asDriver(
  send,
  async (key) => {
    const entity = await pool.get(key);
    const view = await run(entity.review.view());
    return { generation: entity.generation, flight: view.busy ? entity.flight : 0, status: view.status };
  },
);

export const options: Options<ScanLinkReview> = { keys: [...defaultKeys] };
