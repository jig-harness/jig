// Scope: the way of one issue through the installed programs: an enrolled host,
// the administrator's `dispatch` command or the pickup label, the governed reads
// behind it and the host's own feed, and the sweep that finds what is open. The
// in-process suite covers each rule.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { isHostBatchReply } from "../../packages/protocol/src/contract/entry.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { provisionAnchor, withProgram } from "./hub-program-install.ts";
import { list } from "./hub-read-fixture.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  ISSUE_PARTITION,
  issueDelivery,
  openSources,
  readHub,
  REPO_PARTITION,
  sourcesConfig,
  until,
} from "./hub-sources-fixture.ts";

const REPO = "example-owner/sample";
const HOLD_MS = 360_000;
const READ_MS = 25_000;
/** The issue reads a Hub makes of GitHub. */
const ISSUE_READS = new Set(["JigOpenIssues", "JigRepairIssues", "JigIssue"]);

/** The GraphQL query a request sends, or nothing for any other body. */
async function queryOf(request: Request): Promise<string> {
  try {
    const { query } = JSON.parse(await request.clone().text());
    return typeof query === "string" ? query : "";
  } catch {
    return "";
  }
}

/** Holds every issue read at GitHub until it is released. */
function issueReadHold() {
  const gate = Promise.withResolvers<void>();
  const heard = Promise.withResolvers<void>();
  let held = true;
  return {
    /** The fixture's hook: an issue read waits for the release. */
    async app(request: Request): Promise<undefined> {
      if (!held || request.method !== "POST") return undefined;
      const operation = /^query (\w+)/.exec(await queryOf(request))?.[1];
      if (operation === undefined || !ISSUE_READS.has(operation))
        return undefined;
      heard.resolve();
      await gate.promise;
      return undefined;
    },
    /** Settles once an issue read waits. */
    heard: heard.promise,
    release() {
      held = false;
      gate.resolve();
    },
  };
}

/** The value of `promise`, or a failure at the deadline. */
async function within<Value>(what: string, promise: Promise<Value>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${what}`)),
      READ_MS,
    );
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The answer once `isWithheld` no longer holds, or a failure at the deadline. */
async function once<Answer>(
  what: string,
  ask: () => Promise<Answer>,
  isWithheld: (answer: Answer) => boolean,
): Promise<Answer> {
  const end = performance.now() + READ_MS;
  for (;;) {
    const answer = await ask();
    if (!isWithheld(answer)) return answer;
    if (performance.now() > end)
      throw new Error(`timed out waiting for ${what}`);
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

        /** The newest evidence revision the Hub has recorded of an issue. */
        const currentRevision = (number: string) =>
          readHub(config.databasePath, (db) =>
            db
              .query<{ latest: number }, [string, string]>(
                "SELECT latest FROM source_fence WHERE p=? AND target=?",
              )
              .get(ISSUE_PARTITION, JSON.stringify(["1001", number])),
          )?.latest;

        /** After a restart whose issue reads `hold` keeps, a delivery names the
         * offered issue. The offer in `batch` is withheld and its claim refused
         * until the Hub has read the issue again, then it is granted. */
        async function claimOnce(
          batch: Awaited<ReturnType<typeof poll>>,
          hold: ReturnType<typeof issueReadHold>,
          webhooks: string,
        ) {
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
          if (target.targetKind !== "pickup")
            throw new Error("no issue was offered");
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
          await within("the restart's issue read", hold.heard);
          expect(currentRevision(target.itemId)).toBe(evidenceRevision);
          const delivered = await sendRequest(new URL(webhooks), {
            path: "/webhooks/github",
            ...issueDelivery("2026-12-16T11:00:00Z", Number(target.itemId)),
          });
          expect(delivered.status).toBe(202);
          expect({
            offered: evidenceRevision,
            current: currentRevision(target.itemId),
          }).toEqual({
            offered: evidenceRevision,
            current: evidenceRevision + 1,
          });
          expect((await poll(null)).events).toEqual([]);
          expect(await claim(`claim-${offerId}`)).toMatchObject({
            status: 409,
            payload: { code: "stale-revision" },
          });
          hold.release();
          const read = await once(
            "the offer after the read",
            () => poll(null),
            ({ events }) => events.length === 0,
          );
          expect(read.events).toEqual(batch.events);
          // Another read of the restart may still be on its way to the work
          // partition. A host asks again, and so does this one.
          const granted = await once(
            "the grant after the read",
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
        const restarted = issueReadHold();
        apis.state.app = restarted.app;
        await serve(async ({ webhooks }) => {
          if (!served) throw new Error("nothing was offered");
          expect((await poll(served.cursor)).events).toEqual([]);
          await claimOnce(served, restarted, webhooks);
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
        const relabelled = issueReadHold();
        apis.state.app = relabelled.app;
        await serve(async ({ webhooks }) => {
          if (!labelled) throw new Error("nothing was offered");
          await claimOnce(labelled, relabelled, webhooks);
        }, automatic);
        expect(apis.registry.fake.defects).toEqual([]);
      },
    );
  },
  120_000,
);

test.skipIf(!postgres)(
  "a Hub killed in its first sweep reads every open pull request after its restart",
  async () => {
    await withProgram(async ({ cwd, config, clock, run, serve }) => {
      await using apis = await openSources(config.instanceId);
      const { answers, state } = apis;
      const { JigPull: answer = () => ({}) } = answers;
      answers.JigPull = (source, variables) =>
        answer(
          { ...source, pull: { ...source.pull, number: variables.number } },
          variables,
        );
      apis.openPulls([7, 8, 9, 10]);
      const held = Promise.withResolvers<void>();
      const killed = Promise.withResolvers<void>();
      state.app = async (request) => {
        if (request.method !== "POST") return undefined;
        if (!/^query JigPull\b/.test(await queryOf(request))) return undefined;
        held.resolve();
        await killed.promise;
        return new Response("unavailable", { status: 503 });
      };
      const sources = sourcesConfig(cwd, apis.registry);
      await using anchor = await provisionAnchor(postgres ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      run("provision", { sources });
      clock.set(-HOLD_MS);
      const start = { ...apis.start, overrides: { sources } };
      const known = () =>
        readHub(config.databasePath, (db) =>
          db
            .query<{ item: string }, [string]>(
              "SELECT item FROM source_item WHERE p=?",
            )
            .all(REPO_PARTITION),
        );
      // The listing is kept, and no pull request on it was read yet.
      await serve(() => held.promise, { ...start, crash: true });
      expect(known()).toEqual([]);
      delete state.app;
      killed.resolve();
      await serve(async () => {
        await until("every open pull request", () => known().length === 4);
      }, start);
    });
  },
  90_000,
);
