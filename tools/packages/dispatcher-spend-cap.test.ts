// Scope: a whole dispatcher and Hub where the Hub refuses an account. On a
// metered one, the run that takes the last of the day finishes, the next launch
// is refused, its work comes back, and what the host tells the Hub names the
// spend cap. Another payer's account steps in only where the setting says so.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHostCapacity } from "../../packages/hub/src/adapters/viewer/host-capacity.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { PayingAccounts } from "../../packages/hub/src/storage/launch-payer.ts";
import type { SpendCaps } from "../../packages/hub/src/storage/launch-spend.ts";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 60_000;
const STAND_IN = join(import.meta.dir, "runner-kind-harness-program.ts");
const DOLLAR = 1_000_000;
const price = {
  input: DOLLAR,
  output: DOLLAR,
  cacheRead: DOLLAR,
  cacheWrite: DOLLAR,
};
const caps: SpendCaps = new Map([
  [
    "Cedar",
    {
      dailyMicros: 2 * DOLLAR,
      perRunMicros: 2 * DOLLAR,
      timeZone: "UTC",
      prices: new Map([["vendor/model-a", price]]),
    },
  ],
]);

type World = Awaited<ReturnType<typeof openExecutionHost>>;

const linesOf = (file: string): Record<string, unknown>[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

function stored<T>(world: World, sql: string, ...values: string[]): T[] {
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  return db.query<T, string[]>(sql).all(...values);
}

const METERED = {
  name: "metered",
  model: "vendor/model-a",
  slots: 2,
  account: { name: "Cedar", provider: "anthropic" },
  metered: true,
};

async function openWorld(
  suite: Suite,
  name: string,
  settings: { spendCaps?: SpendCaps; payingAccounts?: PayingAccounts } = {},
  runners: readonly object[] = [METERED],
  plan: object = {},
) {
  const world = await openExecutionHost(suite, name, {}, undefined, settings);
  // One sign-in is one account for the host, so each runner has its own.
  const signInOf = (index: number) => {
    const file = world.path(`account-${index}.key`);
    writeFileSync(file, `secret-${index}\n`, { mode: 0o600 });
    return file;
  };
  writeFileSync(
    world.path("runner-kind-plan.json"),
    JSON.stringify({
      limits: { claude: { state: "unknown", reason: "no subscription scope" } },
      ...plan,
    }),
  );
  const program = world.path("stand-in-harness");
  writeFileSync(
    program,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${STAND_IN}' '${world.path()}' "$@"\n`,
  );
  chmodSync(program, 0o755);
  world.configure(
    { program },
    {
      limit: 2,
      runners: runners.map((runner, index) => ({
        kind: "claude",
        baseUrl: "https://provider.example/anthropic",
        procedure: "do-item",
        minutes: 15,
        signIn: signInOf(index),
        ...runner,
      })),
    },
  );
  const loop = world.start({
    CLAUDE_CODE_OAUTH_TOKEN: "unit-claude-secret",
    CODEX_HOME: world.path("unit-codex"),
  });
  await loop.event("following");
  const event = (what: string, fields: Record<string, unknown>) =>
    eventually(what, () =>
      linesOf(world.path("events-0.jsonl")).find((each) =>
        Object.entries(fields).every(([key, value]) => each[key] === value),
      ),
    );
  const orders = () =>
    linesOf(world.path("runner-kind-calls.jsonl"))
      .filter(({ call }) => call === "order")
      .map(({ workId }) => workId);
  const models = () =>
    linesOf(world.path("runner-kind-calls.jsonl"))
      .filter(({ call }) => call === "order")
      .map(({ model }) => model);
  return { models, world, loop, event, orders };
}

describe("a dispatcher on a metered account", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: false });
  }, SLOW);
  afterAll(() => suite?.stop());

  test(
    "launches up to the daily cap and names the cap as the reason after it",
    async () => {
      const { world, loop, event, orders } = await openWorld(
        suite,
        "spend-cap",
        { spendCaps: caps },
      );
      await using _ = world;
      await world.offer({ item: 61, offerId: hex("1"), remaining: 1 });
      await event("the first run finishes", {
        event: "released",
        workId: workIdOf(61),
        reason: "completed",
      });
      await world.offer({ item: 62, offerId: hex("2"), remaining: 1 });
      const reason = "The account has reached its daily spend cap";
      const skipped = await event("the runner is passed over", {
        event: "runner-skipped",
        runner: "metered",
        why: "limit",
        reason,
      });
      // The Hub's wait reached the host: it ends with the account's day.
      expect(Date.parse(String(skipped.until)) % 86_400_000).toBeLessThan(
        120_000,
      );
      await event("the second pickup comes back", {
        event: "released",
        workId: workIdOf(62),
        reason: "runner-budget-exhausted",
      });
      expect(orders()).toEqual([workIdOf(61)]);
      await world.offer({ item: 63, offerId: hex("3"), remaining: 1 });
      await eventually("the Hub knows why the work waits", () =>
        stored<{ details: string }>(
          world,
          "SELECT details FROM observation WHERE details LIKE ?",
          `%${reason}%`,
        ).at(0),
      );
      loop.child.kill("SIGKILL");
      await loop.child.exited;
    },
    SLOW,
  );

  test(
    "starts nothing on a Hub that has no cap for the account",
    async () => {
      const { world, loop, event, orders } = await openWorld(
        suite,
        "spend-uncapped",
      );
      await using _ = world;
      await world.offer({ item: 64, offerId: hex("4"), remaining: 1 });
      await event("the runner is passed over", {
        event: "runner-skipped",
        runner: "metered",
        reason: "The Hub has no spend cap for this metered account",
      });
      await event("the pickup comes back", {
        event: "released",
        workId: workIdOf(64),
        reason: "runner-budget-exhausted",
      });
      expect(orders()).toEqual([]);
      loop.child.kill("SIGKILL");
      await loop.child.exited;
    },
    SLOW,
  );
});

const spent = {
  refusals: {
    "vendor/model-a": { code: "budget-exhausted", reason: "Out of budget" },
  },
};
const own = {
  name: "own",
  model: "vendor/model-a",
  slots: 1,
  account: { name: "Cedar", provider: "anthropic" },
};
const beta = {
  name: "beta",
  model: "vendor/model-b",
  slots: 1,
  account: { name: "Birch", provider: "anthropic" },
};

describe("a dispatcher whose first account is spent in the middle of a run", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: false });
  }, SLOW);
  afterAll(() => suite?.stop());

  const spend = async (name: string, payingAccounts?: PayingAccounts) => {
    const opened = await openWorld(
      suite,
      name,
      payingAccounts ? { payingAccounts } : {},
      [own, beta],
      spent,
    );
    const { world, event } = opened;
    await world.offer({ item: 71, offerId: hex("1"), remaining: 1 });
    await event("the first account ends the run", {
      event: "released",
      workId: workIdOf(71),
      reason: "runner-budget-exhausted",
    });
    await world.offer({ item: 72, offerId: hex("2"), remaining: 1 });
    return opened;
  };

  test(
    "waits when the other account's payer is not allowed, and says so",
    async () => {
      const { world, loop, event, models } = await spend("payer-barred", {
        own: new Set(["Cedar"]),
        standIns: new Set(),
      });
      await using _ = world;
      const reason =
        "Account Birch may not pay for work here until the administrator allows it in Jig's setting payer";
      await event("the other account is passed over", {
        event: "runner-skipped",
        runner: "beta",
        reason,
      });
      await event("the second pickup comes back", {
        event: "released",
        workId: workIdOf(72),
        reason: "runner-budget-exhausted",
      });
      const { hostId } = world.host.state.current();
      const access = {
        repositories: [],
        visibleHostIds: [hostId],
        principalId: "person",
        grantRevision: 1,
        scopeDigest: "scope",
        capabilities: ["health.read", "fleet.read"],
        fleetScope: "all",
      } as unknown as ViewerAccess;
      const fleet = createHostCapacity({
        storage: world.hub.hub,
        repositories: [],
        cursorKey: new Uint8Array(32),
        recoveryEpoch: 0,
        now: world.clock.now,
      });
      const card = await eventually("the card shows the hold", () => {
        const { hosts } = fleet.summary(access);
        return hosts.find(({ circuitBreakerStates }) =>
          circuitBreakerStates.some(
            ({ dependency }) => dependency === "payer:beta",
          ),
        );
      });
      expect(card.circuitBreakerStates).toEqual([
        { dependency: "payer:beta", state: "open", opensUntilAtMs: null },
      ]);
      // The payer's own account is at a limit that ends, and only that one.
      expect(card.accountWalls.map(({ provider }) => provider)).toEqual([
        "own",
      ]);
      const budgets = world.hub.hub
        .accountReports(world.clock.now())
        .flatMap(({ accounts }) => accounts);
      expect(
        budgets.find(({ name }) => name === "Birch")?.limitUntilMs,
      ).toBeNull();
      await world.offer({ item: 73, offerId: hex("3"), remaining: 1 });
      await eventually("the Hub knows why the work waits", () =>
        stored<{ details: string }>(
          world,
          "SELECT details FROM observation WHERE details LIKE ?",
          `%beta: ${reason}. %`,
        ).at(0),
      );
      expect(models()).toEqual(["vendor/model-a"]);
      loop.child.kill("SIGKILL");
      await loop.child.exited;
    },
    SLOW,
  );

  test.each([
    [
      "it stands in for the spent one",
      "payer-stand-in",
      { own: new Set(["Cedar"]), standIns: new Set(["Birch"]) },
    ],
    [
      "it is the payer's own",
      "payer-allowed",
      { own: new Set(["Cedar", "Birch"]), standIns: new Set<string>() },
    ],
    ["nothing is set", "payer-unset", undefined],
  ])(
    "goes on with the other account when %s",
    async (_when, name, paying) => {
      const { world, loop, event, models } = await spend(name, paying);
      await using _ = world;
      await event("the other account finishes the work", {
        event: "released",
        workId: workIdOf(72),
        reason: "completed",
      });
      expect(models()).toEqual(["vendor/model-a", "vendor/model-b"]);
      loop.child.kill("SIGKILL");
      await loop.child.exited;
    },
    SLOW,
  );
});
