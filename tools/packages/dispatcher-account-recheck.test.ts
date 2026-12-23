// An admitted launch must honor an account wait learned after admission, before
// its first provider order. These tests hold a second launch while the first
// refuses on the same sign-in, then let it settle and offer the work again.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import {
  chmodSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 60_000;
const STAND_IN = join(import.meta.dir, "runner-kind-harness-program.ts");

type World = Awaited<ReturnType<typeof openExecutionHost>>;
interface HarnessCall {
  readonly call: string;
  readonly workId?: string;
  readonly attempt?: number;
  readonly model?: string;
  readonly env?: Readonly<Record<string, string>>;
}

function installStandIn(world: World, plan: object): string {
  writeFileSync(world.path("runner-kind-plan.json"), JSON.stringify(plan));
  const wrapper = world.path("stand-in-harness");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${STAND_IN}' '${world.path()}' "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function readHarnessCalls(world: World): HarnessCall[] {
  const file = world.path("runner-kind-calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HarnessCall);
}

function readEvents(world: World, index: number): Record<string, unknown>[] {
  const file = world.path(`events-${index}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function rowsOf<T>(world: World, sql: string, workId: string): T[] {
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  return db.query<T, [string]>(sql).all(workId);
}

function trySignIns(world: World) {
  const shared = world.path("shared.key");
  const other = world.path("other.key");
  writeFileSync(shared, "shared-secret\n", { mode: 0o600 });
  writeFileSync(other, "other-secret\n", { mode: 0o600 });
  return { shared, other };
}

const BASE_URL = "https://provider.example/anthropic";

async function openWorld(suite: Suite, name: string) {
  const world = await openExecutionHost(suite, name);
  const signIns = trySignIns(world);
  const plan = {
    limits: { claude: { state: "unknown", reason: "no subscription scope" } },
    orderBusy: "order-busy",
    refusals: {
      "vendor/model-a": {
        code: "budget-exhausted",
        retryMs: 86_400_000,
        reason: "provider rate limit",
      },
    },
  };
  const wrapper = installStandIn(world, plan);
  world.configure(
    { program: wrapper },
    {
      limit: 2,
      runners: [
        {
          name: "first",
          kind: "claude",
          model: "vendor/model-a",
          baseUrl: BASE_URL,
          procedure: "do-item",
          minutes: 15,
          slots: 1,
          signIn: signIns.shared,
        },
        {
          name: "second",
          kind: "claude",
          model: "vendor/model-b",
          baseUrl: BASE_URL,
          procedure: "do-item",
          minutes: 15,
          slots: 1,
          signIn: signIns.shared,
        },
        {
          name: "other",
          kind: "claude",
          model: "vendor/model-c",
          baseUrl: BASE_URL,
          procedure: "do-item",
          minutes: 15,
          slots: 1,
          signIn: signIns.other,
        },
      ],
    },
  );
  return world;
}

/** Hold the second runner's launch after its handshake until the first refuses
 * on the same sign-in. */
async function holdSecondWhileFirstRefuses(world: World, index: number) {
  const hold = world.path("hold-second");
  const orderBusy = world.path("order-busy");
  writeFileSync(hold, "");
  writeFileSync(orderBusy, "");
  const loop = world.start({
    CLAUDE_CODE_OAUTH_TOKEN: "unit-claude-secret",
    CODEX_HOME: world.path("unit-codex"),
  });
  await loop.event("following");
  await world.offer({
    item: 51,
    offerId: hex("1"),
    remaining: 1,
    labels: ["runner:first"],
  });
  await eventually("the first launch sends its order", () =>
    readHarnessCalls(world).find(
      ({ call, workId }) => call === "order" && workId === workIdOf(51),
    ),
  );
  await world.offer({
    item: 52,
    offerId: hex("2"),
    remaining: 1,
    labels: ["runner:second"],
  });
  await eventually("the second launch settles its receipt", () =>
    world
      .calls()
      .find(({ call, workId }) => call === "held" && workId === workIdOf(52)),
  );
  rmSync(orderBusy);
  await eventually("the shared sign-in's wait is recorded", () =>
    readEvents(world, index).find(
      (event) => event.event === "runner-skipped" && event.runner === "second",
    ),
  );
  return { loop, hold };
}

describe("dispatcher account recheck", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: false });
  }, SLOW);
  afterAll(() => suite?.stop());

  test(
    "a held launch sends no order after its account waits and can be offered again",
    async () => {
      await using world = await openWorld(suite, "account-recheck");
      const { loop, hold } = await holdSecondWhileFirstRefuses(world, 0);
      rmSync(hold);
      const released = await eventually("the held launch settles", () =>
        readEvents(world, 0).find(
          (event) =>
            event.event === "released" &&
            event.workId === workIdOf(52) &&
            event.reason === "runner-budget-exhausted",
        ),
      );
      assert(released);
      await eventually("the first refusal settles too", () =>
        readEvents(world, 0).find(
          (event) =>
            event.event === "released" && event.workId === workIdOf(51),
        ),
      );
      const orders = readHarnessCalls(world).filter(
        ({ call }) => call === "order",
      );
      expect(orders.filter(({ workId }) => workId === workIdOf(52))).toEqual(
        [],
      );
      expect(
        orders.filter(({ workId }) => workId === workIdOf(51)),
      ).toHaveLength(1);
      expect(
        world
          .calls()
          .filter(
            ({ call, workId }) => call === "finish" && workId === workIdOf(52),
          ),
      ).toEqual([]);
      expect(
        rowsOf<{ status: string }>(
          world,
          "SELECT status FROM effect WHERE p='work' AND work_id=? ORDER BY rowid",
          workIdOf(52),
        ),
      ).toEqual([{ status: "settled" }]);
      expect(
        rowsOf<{ terminal: string }>(
          world,
          "SELECT terminal FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no",
          workIdOf(52),
        ),
      ).toEqual([{ terminal: "released:runner-budget-exhausted" }]);
      const [pickup] = rowsOf<{ remaining: number; evaluation: number }>(
        world,
        "SELECT remaining,evaluation FROM work_order WHERE p='work' AND work_id=?",
        workIdOf(52),
      );
      assert(pickup);
      expect(pickup.remaining).toBe(1);

      await world.offer({
        item: 52,
        offerId: hex("3"),
        evaluation: pickup.evaluation + 1,
      });
      const second = await eventually("another sign-in starts the work", () =>
        readHarnessCalls(world).find(
          ({ call, workId, attempt }) =>
            call === "order" && workId === workIdOf(52) && attempt === 2,
        ),
      );
      expect(second).toMatchObject({ model: "vendor/model-c" });
      expect(second.env).toEqual({
        ANTHROPIC_AUTH_TOKEN: "other-secret",
        ANTHROPIC_BASE_URL: BASE_URL,
        ANTHROPIC_API_KEY: "",
      });
      await eventually("the second attempt finishes", () =>
        readEvents(world, 0).find(
          (event) =>
            event.event === "released" &&
            event.workId === workIdOf(52) &&
            event.attempt === 2 &&
            event.reason === "completed",
        ),
      );
      expect(
        rowsOf<{ terminal: string }>(
          world,
          "SELECT terminal FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no",
          workIdOf(52),
        ),
      ).toEqual([
        { terminal: "released:runner-budget-exhausted" },
        { terminal: "released:completed" },
      ]);
      loop.child.kill("SIGKILL");
      await loop.child.exited;
    },
    SLOW,
  );

  test(
    "a killed dispatcher settles the held launch once and sends no duplicate order",
    async () => {
      await using world = await openWorld(suite, "account-recheck-recover");
      const { loop, hold } = await holdSecondWhileFirstRefuses(world, 0);
      const exitBusy = world.path("exit-busy");
      writeFileSync(exitBusy, "");
      rmSync(hold);
      await eventually(
        "the held launch ends and waits to record its exit",
        () =>
          readEvents(world, 0).find(
            (event) =>
              event.event === "ended" &&
              event.workId === workIdOf(52) &&
              event.answer === "ended",
          ),
      );
      loop.child.kill("SIGKILL");
      await loop.child.exited;
      rmSync(exitBusy);
      const next = world.start({
        CLAUDE_CODE_OAUTH_TOKEN: "unit-claude-secret",
        CODEX_HOME: world.path("unit-codex"),
      });
      await eventually("recovery releases the held launch", () =>
        readEvents(world, 1).find(
          (event) =>
            event.event === "released" &&
            event.workId === workIdOf(52) &&
            event.reason === "runner-budget-exhausted",
        ),
      );
      expect(
        [...readEvents(world, 0), ...readEvents(world, 1)].filter(
          (event) =>
            event.event === "released" && event.workId === workIdOf(52),
        ),
      ).toHaveLength(1);
      expect(
        rowsOf<{ status: string }>(
          world,
          "SELECT status FROM effect WHERE p='work' AND work_id=? ORDER BY rowid",
          workIdOf(52),
        ),
      ).toEqual([{ status: "settled" }]);
      expect(
        rowsOf<{ terminal: string }>(
          world,
          "SELECT terminal FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no",
          workIdOf(52),
        ),
      ).toEqual([{ terminal: "released:runner-budget-exhausted" }]);
      expect(
        rowsOf<{ remaining: number }>(
          world,
          "SELECT remaining FROM work_order WHERE p='work' AND work_id=?",
          workIdOf(52),
        ),
      ).toEqual([{ remaining: 1 }]);
      expect(
        readHarnessCalls(world).filter(
          ({ call, workId }) => call === "order" && workId === workIdOf(52),
        ),
      ).toEqual([]);
      next.child.kill("SIGKILL");
      await next.child.exited;
    },
    SLOW,
  );

  test(
    "a shutdown while the launch settles sends no order and settles once",
    async () => {
      await using world = await openWorld(suite, "account-recheck-shutdown");
      const { loop, hold } = await holdSecondWhileFirstRefuses(world, 0);
      loop.child.kill("SIGTERM");
      await loop.event("stopping");
      rmSync(hold);
      const released = await eventually("the held launch settles", () =>
        readEvents(world, 0).find(
          (event) =>
            event.event === "released" &&
            event.workId === workIdOf(52) &&
            event.reason === "runner-budget-exhausted",
        ),
      );
      assert(released);
      await loop.ended(0);
      expect(
        readEvents(world, 0).filter(
          (event) =>
            event.event === "released" && event.workId === workIdOf(52),
        ),
      ).toHaveLength(1);
      expect(
        rowsOf<{ status: string }>(
          world,
          "SELECT status FROM effect WHERE p='work' AND work_id=? ORDER BY rowid",
          workIdOf(52),
        ),
      ).toEqual([{ status: "settled" }]);
      expect(
        rowsOf<{ terminal: string }>(
          world,
          "SELECT terminal FROM attempt WHERE p='work' AND work_id=? ORDER BY attempt_no",
          workIdOf(52),
        ),
      ).toEqual([{ terminal: "released:runner-budget-exhausted" }]);
      expect(
        readHarnessCalls(world).filter(
          ({ call, workId }) => call === "order" && workId === workIdOf(52),
        ),
      ).toEqual([]);
    },
    SLOW,
  );
});
