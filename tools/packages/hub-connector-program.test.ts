// Scope: an enrolled private connector as the installed Hub serves it: joined
// and granted through the installed commands, its reports beside signed
// deliveries of the same items, and its grant narrowed while one commits. The
// package suites cover each rule; this proves the program has them.
import { SQL } from "bun";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createHubTransport } from "../../packages/integration/src/hub-transport.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  connectorCalls,
  type Envelope,
  issue,
  refusal,
} from "./hub-connector-fixture.ts";
import { replied } from "./hub-intake-fixture.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  openSources,
  pullDelivery,
  readHub,
  REPO_PARTITION,
  sourcesConfig,
  until,
} from "./hub-sources-fixture.ts";

const FIRST_START_HOLD_MS = 360_000;
const REPOSITORY = "example-owner/sample";
const TRACKER = trackerPartition("tracker");

const tracker = {
  sourceInstanceId: "tracker",
  scope: "team",
  factFamilies: ["tracker" as const, "inventory" as const],
  trackerFactFamilies: ["issue-state" as const],
};
const forge = {
  sourceInstanceId: "github.com",
  scope: REPOSITORY,
  factFamilies: ["forge" as const, "inventory" as const],
};
const reporting = (...sourceBindings: (typeof tracker | typeof forge)[]) => ({
  repositories: [],
  queues: [],
  sourceBindings,
});

/** Keep the recovery log from taking another entry until it is released. */
async function holdLog(address: string) {
  const owner = new SQL(address, { max: 1 });
  const released = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const holding = owner.begin(async (tx) => {
    await tx`LOCK TABLE public.recovery_entry IN ACCESS EXCLUSIVE MODE`;
    held.resolve();
    await released.promise;
  });
  await held.promise;
  return async () => {
    released.resolve();
    await holding;
    await owner.close();
  };
}

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "take an enrolled connector's reports on the installed Hub, and nothing its grant does not cover",
  async () => {
    await withProgram(
      async ({ cwd, config, run, serve, enrollment, clock }) => {
        await using apis = await openSources(config.instanceId);
        const sources = sourcesConfig(cwd, apis.registry);
        await using anchor = await provisionAnchor(postgres ?? "");
        writeFileSync(config.recoveryUrlFile, anchor.writer);
        writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
        run("provision", { sources });
        const start = { ...apis.start, overrides: { sources } };
        const observed = () =>
          readHub(config.databasePath, (db) =>
            db
              .query<{ p: string; target: string; revision: number }, []>(
                "SELECT p,binding AS target,revision FROM observation WHERE json_extract(details,'$.trust')='connector' ORDER BY p,target,revision",
              )
              .all()
              .map(({ p, target, revision }) => [p, target, revision]),
          );
        const pullReads = () =>
          apis.asked.filter((name) => name === "JigPull").length;

        // The first start reads a clock six minutes behind, so its hold is over
        // at the real time.
        clock.set(-FIRST_START_HOLD_MS);
        let first: Envelope | undefined;
        let connector: ReturnType<typeof connectorCalls> | undefined;
        await serve(
          async ({ host, webhooks }) => {
            clock.set(0);
            const programs = enrollment(host);
            const { hostId } = await programs.join({
              role: "integration",
              label: "connector",
              scope: reporting(tracker, forge),
            });
            const calls = connectorCalls(
              "walk",
              createHubTransport({
                enrollmentFile: programs.enrollmentFile,
                target: {
                  hubInstanceId: config.instanceId,
                  credentialId: hostId,
                },
                now: clock.now,
              }),
            );
            connector = calls;
            const report = (itemId: string, id?: string) =>
              calls.call(
                "tracker.observed",
                { observations: [issue(itemId)] },
                id,
              );

            // A signed batch is stored, and its repeat gets the first reply.
            first = await report("a", "first");
            expect(first).toMatchObject({
              kind: "intake.accepted",
              payload: { acceptedCount: 1 },
            });
            expect(await report("a", "first")).toEqual(first);
            expect(observed()).toEqual([[TRACKER, '["team","a"]', 1]]);

            // The credential reaches no work, no effect and no source write.
            const outside = refusal("outside-scope");
            for (const [kind, payload] of [
              ["work.claim", {}],
              ["effect.reserve", { effectKind: "launch" }],
              ["effect.reserve", { effectKind: "forge.write" }],
              ["effect.reserve", { effectKind: "tracker.write" }],
              ["effect.consume", {}],
            ] as const)
              expect(await calls.call(kind, payload), kind).toEqual(outside);

            // A delivery and two reports of one pull request, sent while the
            // reader rests after its last read, lead to one read of it.
            const deliver = async (action: string) =>
              replied(
                await sendRequest(new URL(webhooks), {
                  path: "/webhooks/github",
                  ...pullDelivery({ action }),
                }),
              );
            const hint = (sourceRevision: number) =>
              calls.call("forge.observed", {
                observations: [
                  {
                    sourceInstanceId: forge.sourceInstanceId,
                    repo: REPOSITORY,
                    prNumber: 7,
                    sourceRevision,
                    observedAtMs: clock.now(),
                    headSha: "a".repeat(40),
                    baseSha: "b".repeat(40),
                    mergeableState: "unknown",
                    unresolvedThreadCount: 0,
                  },
                ],
              });
            const settled = () =>
              readHub(
                config.databasePath,
                (db) =>
                  db
                    .query(
                      "SELECT 1 FROM source_item WHERE p=? AND item='[\"pull\",7]' AND title='Add a sample'",
                    )
                    .get(REPO_PARTITION) !== null,
              );
            await until("the repository's partition", () =>
              readHub(config.databasePath, (db) =>
                db
                  .query("SELECT 1 FROM partition_head WHERE p=?")
                  .get(REPO_PARTITION),
              ),
            );
            expect(await deliver("opened")).toMatchObject({ status: 202 });
            await until("the first read", settled);
            const before = pullReads();
            const hints = await Promise.all([
              hint(1),
              deliver("labeled"),
              hint(2),
            ]);
            expect(hints).toMatchObject([
              { kind: "intake.accepted" },
              { status: 202 },
              { kind: "intake.accepted" },
            ]);
            await until("the read of the hints", () => pullReads() > before);
            await Bun.sleep(3_000);
            expect(pullReads()).toBe(before + 1);

            // A whole scan that misses the pull request makes the Hub look.
            const boundary = await calls.call("intake.inventory.start", {
              sourceInstanceId: forge.sourceInstanceId,
              scope: REPOSITORY,
              factFamily: "forge",
            });
            const { scanBoundaryId, grantRevision } = boundary.payload;
            expect(
              await calls.call("intake.inventory.submit", {
                scanBoundaryId,
                grantRevision,
                pageSeq: 1,
                totalPages: 1,
                complete: true,
                consistencyMode: "individually-confirmed",
                presentIds: [],
                snapshotToken: "snapshot",
              }),
            ).toMatchObject({ kind: "intake.accepted" });
            await until(
              "the Hub's own read of the missing row",
              () => pullReads() > before + 1,
            );
            expect(settled()).toBe(true);

            // A report is admitted while another write holds up the log, and the
            // administrator takes its source away before it can commit.
            const release = await holdLog(anchor.owner);
            const committing = report("b");
            await Bun.sleep(500);
            const waiting = report("c");
            await Bun.sleep(500);
            const narrowed = programs.grant(hostId, reporting(forge));
            await Bun.sleep(1_500);
            await release();
            // The one ahead is kept or refused: the Hub's own writes may have
            // come before it.
            await committing;
            expect(await waiting).toEqual(refusal("grant-stale"));
            expect(await narrowed).toMatchObject({ scope: reporting(forge) });
            expect(await report("d")).toEqual(outside);
            const stored = observed().map(([, target]) => target);
            expect(stored).toContain('["team","a"]');
            expect(stored).not.toContain('["team","c"]');
            expect(stored).not.toContain('["team","d"]');
            await programs.grant(hostId, reporting(forge, tracker));
          },
          { ...start, crash: true },
        );

        // The killed Hub's successor still knows the reply.
        await serve(async () => {
          expect(
            await connector?.call(
              "tracker.observed",
              { observations: [issue("a")] },
              "first",
            ),
          ).toEqual(first);
        }, start);
      },
    );
  },
  180_000,
);
