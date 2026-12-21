// Scope: the way of one issue through the installed programs: an enrolled host,
// the administrator's `dispatch` command or the pickup label, the governed reads
// behind it and the host's own feed. The in-process suite covers each rule.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { isHostBatchReply } from "../../packages/protocol/src/contract/entry.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { list } from "./hub-read-fixture.ts";
import {
  ISSUE_PARTITION,
  openSources,
  readHub,
  sourcesConfig,
  until,
} from "./hub-sources-fixture.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;
const READ_MS = 25_000;

/** The answer once the Hub has read its sources again, as it does after each
 * start. Until then its feed leaves out an offer that rests on one of them, and
 * a claim of it is refused as `stale-revision`. */
async function onceRead<Answer>(
  ask: () => Promise<Answer>,
  isWithheld: (answer: Answer) => boolean,
): Promise<Answer> {
  const end = performance.now() + READ_MS;
  for (;;) {
    const answer = await ask();
    if (!isWithheld(answer) || performance.now() > end) return answer;
    await Bun.sleep(50);
  }
}

const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL;
test.skipIf(!postgres)(
  "offer one issue to the enrolled host on the installed Hub, also after a restart",
  async () => {
    await withProgram(
      async ({ cwd, config, clock, run, serve, enrollment }) => {
        await using apis = await openSources(config.instanceId);
        const sources = sourcesConfig(cwd, apis.registry);
        await using anchor = await provisionAnchor(postgres ?? "");
        writeFileSync(config.recoveryUrlFile, anchor.writer);
        writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
        run("provision", { sources });
        const start = { ...apis.start, overrides: { sources } };

        /** What the enrolled host's feed holds after a cursor. */
        async function ask(path: string, message: object) {
          const enrolled = openEnrollmentState(
            join(cwd, "state"),
            config.instanceId,
          ).read();
          if (!enrolled) throw new Error("the host is not enrolled");
          const wall = { now: clock.now, sleep: () => Promise.resolve() };
          return signedBy(enrolled, enrolled, wall, path, message)();
        }

        async function poll(cursor: string | null, waitMs = 0) {
          const { status: _status, ...reply } = await ask("/v1/feed", {
            kind: "host.feed",
            v: 1,
            id: "poll",
            payload: { cursor, waitMs },
          });
          if (!isHostBatchReply(reply))
            throw new Error(`no batch: ${JSON.stringify(reply)}`);
          return reply.payload;
        }

        const pollOnceRead = () =>
          onceRead(
            () => poll(null),
            ({ events }) => events.length === 0,
          );

        async function claimOnce(batch: Awaited<ReturnType<typeof poll>>) {
          const event = batch.events[0];
          if (event?.kind !== "work.offered")
            throw new Error("nothing was offered");
          const {
            offerId,
            workId,
            evidenceRevision,
            evaluationGeneration,
            grantRevision,
            target,
          } = event.payload;
          const claim = (id: string) =>
            ask("/v1/work/claim", {
              kind: "work.claim",
              v: 1,
              id,
              payload: {
                offerId,
                workId,
                expectedEvidenceRevision: evidenceRevision,
                evaluationGeneration,
                grantRevision,
                idempotencyKey: id,
              },
            });
          const granted = await onceRead(
            () => claim(`claim-${offerId}`),
            ({ payload }) => payload.code === "stale-revision",
          );
          expect(granted).toMatchObject({
            status: 200,
            kind: "work.granted",
            payload: { attempt: 1, target },
          });
          const replay = await claim(`claim-${offerId}`);
          expect(replay).toMatchObject({
            status: 200,
            payload: { attempt: 1, target, replayed: true },
          });
          expect(await claim(`duplicate-${offerId}`)).toMatchObject({
            status: 409,
            payload: { code: "offer-expired" },
          });
          expect((await poll(null)).events).toEqual([]);
        }

        // The Hub's first six minutes end at the test's own time.
        clock.set(-HOLD_MS);
        let served: Awaited<ReturnType<typeof poll>> | undefined;
        await serve(async ({ host }) => {
          const programs = enrollment(host, REPO);
          const dispatch = (issue: string, code?: number) =>
            programs.administer(["dispatch", issue], code);
          expect(await dispatch(`${REPO}#12`, 1)).toStartWith(
            "quarantine-active: nothing new is admitted until",
          );
          // No delivery named the issue. The listing found it.
          const issue = await until("the listed issue", () =>
            readHub(
              config.databasePath,
              (db) =>
                db
                  .query("SELECT title,source_state FROM source_item WHERE p=?")
                  .get(ISSUE_PARTITION) ?? undefined,
            ),
          );
          expect(issue).toEqual({
            title: "Sample issue",
            source_state: "open",
          });
          clock.set(0);
          expect(await dispatch(REPO, 1)).toStartWith("invalid-request:");
          expect(await dispatch(`${REPO}#12`, 1)).toStartWith("no-host:");
          const { hostId } = await programs.join();
          expect(await dispatch("example-owner/other#12", 1)).toStartWith(
            "not-bound:",
          );
          const held = poll(null, 20_000);
          const offered = await dispatch("Example-Owner/Sample#12");
          expect(offered).toMatchObject({ hostId, title: "Sample issue" });
          served = await held;
          expect(served.events).toMatchObject([
            {
              kind: "work.offered",
              payload: { offerId: offered.offerId, repo: REPO },
            },
          ]);
          expect(await dispatch(`${REPO}#12`, 1)).toStartWith(
            "already-offered:",
          );
          const record = join(cwd, "priorities.yaml");
          writeFileSync(
            record,
            "{ format: priorities/v1, level: individual, scope: owner, revision: 2, objectives: [] }",
          );
          const priorities = (args: string[], code?: number) =>
            programs.administer(["priorities", ...args], code);
          expect(await priorities(["--file", record])).toMatchObject({
            recorded: true,
          });
          expect(await priorities([])).toMatchObject({
            individual: { revision: 2 },
            records: [],
          });
          expect(await priorities(["--weights", record], 1)).toStartWith(
            "invalid-request:",
          );
        }, start);
        await serve(async () => {
          expect((await pollOnceRead()).events).toEqual(served?.events ?? []);
          expect((await poll(served?.cursor ?? null)).events).toEqual([]);
          if (!served) throw new Error("nothing was offered");
          await claimOnce(served);
        }, start);

        // With a pickup label, a marked issue needs no command.
        const labels = list([{ name: "pickup" }]);
        apis.open([{}, { number: 13, labels }]);
        const github = { ...sources.github, pickupLabel: "pickup" };
        const automatic = {
          ...apis.start,
          overrides: { sources: { ...sources, github } },
        };
        let labelled: Awaited<ReturnType<typeof poll>> | undefined;
        await serve(async () => {
          labelled = await poll(served?.cursor ?? null, 20_000);
          expect(labelled.events).toMatchObject([
            {
              kind: "work.offered",
              payload: {
                workId: "issue:github.com:1001:13",
                target: { itemId: "13" },
              },
            },
          ]);
        }, automatic);
        await serve(async () => {
          const recovered = await pollOnceRead();
          expect(recovered.events).toEqual(labelled?.events ?? []);
          await claimOnce(recovered);
        }, automatic);
        expect(apis.registry.fake.defects).toEqual([]);
      },
    );
  },
  120_000,
);
