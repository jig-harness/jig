// Scope: a refusal of the Hub that is meant for one attempt, on the dispatcher
// program and a real Hub. It ends that attempt alone, and the host's other work
// goes on in the same process. A refusal of the host itself still ends it.
import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { REPLACED } from "../../packages/dispatcher/src/host/unit.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import {
  type RefusalCode,
  RequestRefusal,
} from "../../packages/hub/src/server/refusal.ts";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import {
  postgresAddress,
  recoveryDatabase,
} from "./recovery-log/postgres-fixture.ts";

const SLOW = 120_000;
const RUNNERS = { runners: [{ name: "claude", slots: 2 }], limit: 2 };

/** A follow-up's work, by the item it is offered as, and its pull request. */
const WAITING = { item: 21, pull: 41, offerId: hex("b") };
const REFUSED = { item: 22, pull: 42, offerId: hex("c") };
type Work = typeof WAITING;

/** What the Hub does before it answers for the evidence of a work. */
type Before = (workId: string) => Promise<void> | void;

async function postgresLog() {
  const database = await recoveryDatabase("hub", ["directory", "work"]);
  return {
    recovery: {
      log: database.use(openPostgresRecoveryLog(database.login("writer"))),
      coordinator: database.use(
        openPostgresRecoveryCoordinator(database.login("operator")),
      ),
    },
    [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
  };
}

async function postgresStore() {
  const database = await disposableDatabase(
    postgresAddress ?? "",
    "storage",
    [],
    "C",
  );
  return {
    postgres: { url: database.url.href },
    [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
  };
}

interface HubBackends {
  readonly recovery?: Awaited<ReturnType<typeof postgresLog>>["recovery"];
  readonly postgres?: { readonly url: string };
}

/** The Hub makes a follow-up's offer only of a merge that it watched. This
 * writes into the recorded offer what that watch would have found. Says whether
 * it could: the Hub runs in this process and may be in a transaction of its
 * own, which goes on only once this gives way. */
async function bindToMerge(
  config: {
    readonly databasePath: string;
    readonly postgres?: { readonly url: string };
  },
  work: Work,
  mergeSha: string,
) {
  const issue = `issue:forge:repository:${work.item + 100}`;
  const followup = JSON.stringify({
    mergeSha,
    prNumber: work.pull,
    issue,
  });
  if (config.postgres) {
    const db = new SQL(config.postgres.url, { max: 1, connectionTimeout: 5 });
    try {
      await db`UPDATE offer SET payload=jsonb_set(payload::jsonb,'{followup}',CAST(${followup} AS text)::jsonb)::text WHERE offer_id=${work.offerId}`;
      return true;
    } finally {
      await db.close({ timeout: 1 });
    }
  }
  using db = new Database(config.databasePath, { readwrite: true });
  try {
    db.query(
      "UPDATE offer SET payload=json_set(payload,'$.followup',json(?)) WHERE offer_id=?",
    ).run(followup, work.offerId);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_BUSY") return false;
    throw error;
  }
}

/** A host with two places for follow-ups. */
async function openFollowups(
  suite: Suite,
  name: string,
  before: Before,
  backends: HubBackends = {},
) {
  // No launch may be asked for before its offer names the merge.
  const bound = new Map(
    [WAITING, REFUSED].map(({ item }) => [
      workIdOf(item),
      Promise.withResolvers<void>(),
    ]),
  );
  const world = await openExecutionHost(suite, name, {}, undefined, {
    ...(backends.recovery ? { recovery: backends.recovery } : {}),
    ...(backends.postgres ? { postgres: backends.postgres } : {}),
    watched: (kind, handle) =>
      kind === "world.read"
        ? async (request) => {
            const { payload } = request.message as unknown as {
              payload: { workId: string };
            };
            await bound.get(payload.workId)?.promise;
            await before(payload.workId);
            return await handle(request);
          }
        : handle,
  });
  world.configure({}, RUNNERS);
  // The publisher's reads of the merge, beside the issues of the fixture.
  writeFileSync(
    world.path("gh.sh"),
    `case "$last" in *"/comments?"*|*"/issues?"*) echo '[]'; exit 0 ;; esac\n`,
  );
  const verdict = {
    mergeSha: world.baseSha,
    settledArms: [{ armId: "tracker", status: "settled" }],
    summary: "Nothing is left.",
  };
  const artifact = {
    artifactId: "verdict",
    kind: "followup-verdict",
    relativePath: "verdict.json",
  };
  planAgent(suite, {
    files: {
      "verdict.json": JSON.stringify(verdict),
      "jig-result.json": JSON.stringify({
        schema: "jig-worker-result/v1",
        summary: "Looked.",
        artifacts: [artifact],
      }),
    },
    stdout: USAGE_LINE,
  });
  const of = ({ item }: Work, event: string) =>
    readFileSync(world.path("events-0.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((each) => each.event === event && each.workId === workIdOf(item));
  return Object.assign(world, {
    of,
    async offerFollowup(work: Work) {
      const { item, pull, offerId } = work;
      const merged = {
        merged: true,
        merge_commit_sha: world.baseSha,
        merged_at: "2026-12-16T10:00:00Z",
        head: { ref: `jig/issue-${item + 100}-1`, sha: world.baseSha },
        base: { sha: world.baseSha },
      };
      world.setIssue({ state: "closed", comments: 0 }, item + 100);
      world.setIssue(merged, pull);
      await world.offer({
        item,
        offerId,
        target: {
          targetKind: "followup",
          prNumber: pull,
          mergeSha: world.baseSha,
          baseBranch: "main",
          owedArms: ["tracker"],
        },
      });
      await eventually(
        "the work is claimed",
        () => of(work, "claimed").length > 0,
      );
      await eventually("the offer names the merge", () =>
        bindToMerge(world.hub.config, work, world.baseSha),
      );
      bound.get(workIdOf(item))?.resolve();
    },
    /** Each attempt that the Hub granted, and how it ended there. */
    async ends() {
      if (world.hub.config.postgres) {
        const db = new SQL(world.hub.config.postgres.url, {
          max: 1,
          connectionTimeout: 5,
        });
        try {
          const rows = await db<
            { work_id: string; terminal: string | null }[]
          >`SELECT work_id,terminal FROM attempt ORDER BY work_id`;
          return rows.map(({ work_id, terminal }) => [work_id, terminal]);
        } finally {
          await db.close({ timeout: 1 });
        }
      }
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      return db
        .query("SELECT work_id,terminal FROM attempt ORDER BY work_id")
        .values();
    },
  });
}

describe.skipIf(skipsIsolation("a refusal of the Hub"))(
  "a refusal of the Hub",
  () => {
    let suite: Suite;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
    }, SLOW);
    afterAll(() => suite?.stop());

    /** One attempt waits for its evidence while the Hub refuses the other one:
     * its evidence with `code`, or else its result. */
    async function refusedBeside(
      name: string,
      code?: RefusalCode,
      backends?: HubBackends,
    ) {
      const answers = Promise.withResolvers<void>();
      let waits = 0;
      const world = await openFollowups(
        suite,
        name,
        async (workId) => {
          if (workId === workIdOf(REFUSED.item)) {
            if (code) throw new RequestRefusal(code);
            return;
          }
          waits += 1;
          await answers.promise;
        },
        backends,
      );
      if (!code)
        writeFileSync(world.path("finish-refused"), workIdOf(REFUSED.item));
      const host = world.start();
      await host.event("following");
      await world.offerFollowup(WAITING);
      await eventually("one waits for its evidence", () => waits > 0);
      await world.offerFollowup(REFUSED);
      return { world, host, answers };
    }

    /** The other attempt was never touched, and does its work once. */
    async function expectOtherDone({
      world,
      host,
      answers,
    }: Awaited<ReturnType<typeof refusedBeside>>) {
      // Wait for the refused one's slot to leave disk, not just the `released`
      // log line, which is written before usage reporting and slot removal.
      await eventually(
        "the refused attempt frees its slot, or the dispatcher exits",
        () =>
          host.child.exitCode !== null ||
          world
            .slots()
            .every(({ offer }) => offer.workId !== workIdOf(REFUSED.item)),
        SLOW / 2,
      );
      assert.equal(host.child.exitCode, null, "the dispatcher ended");
      expect(world.of(WAITING, "stopping")).toEqual([]);
      // The refused one's slot is free again.
      expect(world.slots()).toMatchObject([
        { phase: "granted", grant: { workId: workIdOf(WAITING.item) } },
      ]);
      answers.resolve();
      await eventually(
        "the other one ends and frees its slot, or the dispatcher exits",
        () =>
          host.child.exitCode !== null ||
          (world.of(WAITING, "released").length > 0 &&
            world.slots().length === 0),
        SLOW / 2,
      );
      assert.equal(host.child.exitCode, null, "the dispatcher ended");
      expect(world.of(WAITING, "claimed")).toHaveLength(1);
      expect(world.of(WAITING, "started")).toHaveLength(1);
      host.child.kill("SIGTERM");
      await host.ended(0);
    }

    async function evidenceRefused(name: string, backends?: HubBackends) {
      const refused = await refusedBeside(name, "stale-revision", backends);
      await using world = refused.world;
      await expectOtherDone(refused);
      expect(world.of(REFUSED, "attempt-refused")).toMatchObject([
        {
          attempt: 1,
          code: "stale-revision",
          reason: "The source revision conflicts with existing evidence",
        },
      ]);
      expect(world.of(REFUSED, "started")).toEqual([]);
      expect(await world.ends()).toEqual([
        [workIdOf(WAITING.item), "released:completed"],
        [workIdOf(REFUSED.item), "released:refused-before-launch"],
      ]);
    }

    test(
      "of one attempt's evidence leaves another that waits for its own alone",
      () => evidenceRefused("refused"),
      SLOW,
    );

    test.skipIf(!postgresAddress)(
      "of one attempt's evidence does so with the recovery log on PostgreSQL",
      async () => {
        await using log = await postgresLog();
        await evidenceRefused("refused-postgres", { recovery: log.recovery });
      },
      SLOW,
    );

    test.skipIf(!postgresAddress)(
      "of one attempt's evidence does so with the Hub's store on PostgreSQL",
      async () => {
        await using store = await postgresStore();
        await evidenceRefused("refused-postgres-store", {
          postgres: store.postgres,
        });
      },
      SLOW,
    );

    test.skipIf(!postgresAddress)(
      "of one attempt's evidence does so with both store and recovery log on PostgreSQL",
      async () => {
        await using store = await postgresStore();
        await using log = await postgresLog();
        await evidenceRefused("refused-postgres-both", {
          postgres: store.postgres,
          recovery: log.recovery,
        });
      },
      SLOW,
    );

    test(
      "of one attempt's result leaves another that waits for its evidence alone",
      async () => {
        const refused = await refusedBeside("result");
        await using world = refused.world;
        await expectOtherDone(refused);
        expect(world.of(REFUSED, "attempt-refused")).toMatchObject([
          { attempt: 1, code: "stale-evidence" },
        ]);
        expect(world.of(REFUSED, "released")).toMatchObject([
          { reason: "host-shutdown" },
        ]);
        expect(world.of(REFUSED, "claimed")).toHaveLength(1);
        expect(world.of(REFUSED, "started")).toHaveLength(1);
      },
      SLOW,
    );

    test(
      "that says only not now is asked again, and the work starts once",
      async () => {
        const passing: RefusalCode[] = [
          "hub-busy",
          "recovery-paused",
          "deadline-passed",
          "internal-defect",
        ];
        await using world = await openFollowups(suite, "passing", () => {
          const code = passing.shift();
          if (code) throw new RequestRefusal(code);
        });
        const host = world.start();
        await host.event("following");
        await world.offerFollowup(WAITING);
        await eventually(
          "the work frees its slot, or the dispatcher exits",
          () => host.child.exitCode !== null || world.slots().length === 0,
          SLOW / 2,
        );
        assert.equal(host.child.exitCode, null, "the dispatcher ended");
        expect(passing).toEqual([]);
        expect(world.of(WAITING, "started")).toHaveLength(1);
        expect(await world.ends()).toEqual([
          [workIdOf(WAITING.item), "released:completed"],
        ]);
      },
      SLOW,
    );

    test.each([
      ["credential-revoked", REPLACED],
      ["credential-suspended", 1],
    ] as const)(
      "that is about the host still ends the dispatcher: %s",
      async (code, exitCode) => {
        const { world, host } = await refusedBeside(code, code);
        await using _ = world;
        await eventually(
          "the dispatcher exits",
          () => host.child.exitCode !== null,
          SLOW / 2,
        );
        await host.ended(exitCode);
        expect(world.of(REFUSED, "attempt-refused")).toEqual([]);
      },
      SLOW,
    );
  },
);
