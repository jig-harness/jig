// Scope: a whole dispatcher and Hub on a metered account. The run that takes
// the last of the day finishes, the next launch is refused, its work comes back,
// and what the host tells the Hub names the spend cap.
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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

async function openWorld(suite: Suite, name: string, spendCaps?: SpendCaps) {
  const world = await openExecutionHost(suite, name, {}, undefined, {
    ...(spendCaps ? { spendCaps } : {}),
  });
  const signIn = world.path("metered.key");
  writeFileSync(signIn, "metered-secret\n", { mode: 0o600 });
  writeFileSync(
    world.path("runner-kind-plan.json"),
    JSON.stringify({
      limits: { claude: { state: "unknown", reason: "no subscription scope" } },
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
      runners: [
        {
          name: "metered",
          kind: "claude",
          model: "vendor/model-a",
          baseUrl: "https://provider.example/anthropic",
          procedure: "do-item",
          minutes: 15,
          slots: 2,
          signIn,
          account: { name: "Cedar", provider: "anthropic" },
          metered: true,
        },
      ],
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
  return { world, loop, event, orders };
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
        caps,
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
