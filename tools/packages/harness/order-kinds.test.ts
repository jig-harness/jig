// One round trip of every kind of work order through the installed harness:
// the files an agent leaves become the reply of its kind, with the identities
// of the order and nothing the agent claimed; and what does not answer the
// order is refused before anything is proposed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { HARNESS } from "../../../packages/harness/src/isolation-check.ts";
import { git } from "./git-fixture.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentLog,
  BASE,
  conflictPlan,
  Dispatcher,
  handshake,
  HEAD,
  MERGE,
  message,
  newAttempt,
  planAgent,
  USAGE_LINE,
} from "./session.ts";
import { type Home, installInto, startSuite, type Suite } from "./suite.ts";

type Fields = Record<string, unknown>;

interface Work {
  readonly kind: string;
  /** The fields only this kind of order has, and what its evidence adds. */
  readonly own: Fields;
  readonly evidence?: Fields;
  /** The agent's files with their kind, and what its result reports. */
  readonly files: Readonly<Record<string, readonly [string, unknown]>>;
  readonly reports?: Fields;
  /** The reply, with the fields only this kind has. */
  readonly reply: string;
  readonly payload: Fields;
}

const PATCH =
  "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n";
const PULL = { prNumber: 7, headSha: HEAD };
const PAGE = { inventoryDigest: digestOf("inventory"), offset: 0, total: 2 };
const THREAD = { threadId: "t1", threadRevision: 2 };
const FINDING = {
  sourceKind: "review-body",
  sourceId: "body-1",
  sourceRevision: 3,
  findingId: "finding-1",
};

const WORK = {
  pickup: {
    kind: "pickup.execute",
    own: { itemId: "12", baseSha: BASE },
    files: {
      "a.patch": ["patch", PATCH],
      "pr.json": ["pr-draft", { title: "Add it", body: "Why.", draft: true }],
    },
    // Work that starts from an item has no pull request to show yet.
    evidence: {
      pr: undefined,
      tracker: {
        sourceInstanceId: "forge",
        itemId: "12",
        state: "open",
        labels: [],
        title: "Say hello",
      },
    },
    reports: { proposedBranch: "jig/item-12" },
    reply: "pickup.proposed",
    payload: { proposedBranch: "jig/item-12", patchDigest: digestOf(PATCH) },
  },
  review: {
    kind: "review.respond",
    own: { ...PULL, threads: [THREAD] },
    files: {
      "replies.json": [
        "review-reply",
        { replies: [{ ...THREAD, body: "Done." }] },
      ],
    },
    reports: {
      threadOutcomes: [{ ...THREAD, disposition: "replied" }],
      summaryOutcomes: [],
    },
    reply: "review.proposed",
    payload: { threadOutcomes: [{ ...THREAD, disposition: "replied" }] },
  },
  reviewPage: {
    kind: "review.respond",
    own: { ...PULL, threads: [], threadsInSnapshot: true, reviewPage: PAGE },
    evidence: {
      reviewPage: PAGE,
      threads: [{ ...THREAD, resolved: false }],
      summaryFindings: [{ ...FINDING, authorId: "r-1", body: "Too late." }],
    },
    files: { "a.patch": ["patch", PATCH] },
    reports: {
      threadOutcomes: [{ ...THREAD, disposition: "fixed" }],
      summaryOutcomes: [{ ...FINDING, disposition: "deferred" }],
    },
    reply: "review.proposed",
    payload: {
      reviewPage: PAGE,
      threadOutcomes: [{ ...THREAD, disposition: "fixed" }],
      summaryOutcomes: [{ ...FINDING, disposition: "deferred" }],
      patchDigest: digestOf(PATCH),
    },
  },
  ci: {
    kind: "ci.repair",
    own: { ...PULL, branch: "jig/feat-7", failedChecks: ["test"] },
    files: { "a.patch": ["patch", PATCH] },
    reports: { checksPassed: false, unrelatedChecks: [] },
    reply: "ci.proposed",
    payload: {
      expectedHeadSha: HEAD,
      localChecksPassed: false,
      unrelatedChecks: [],
      patchDigest: digestOf(PATCH),
    },
  },
  unrelated: {
    kind: "ci.repair",
    own: { ...PULL, branch: "jig/feat-7", failedChecks: ["test"] },
    files: { "why.txt": ["log-summary", "The base fails too."] },
    reports: { checksPassed: false, unrelatedChecks: ["test"] },
    reply: "ci.proposed",
    payload: {
      expectedHeadSha: HEAD,
      localChecksPassed: false,
      unrelatedChecks: ["test"],
    },
  },
  followup: {
    kind: "followup.execute",
    own: { prNumber: 7, mergeSha: MERGE, owedArms: ["tracker", "release"] },
    evidence: {
      pr: {
        prNumber: 7,
        branch: "jig/feat-7",
        headSha: HEAD,
        baseSha: BASE,
        mergeSha: MERGE,
        mergeableState: "clean",
      },
    },
    files: {
      "verdict.json": [
        "followup-verdict",
        {
          mergeSha: MERGE,
          settledArms: [
            { armId: "tracker", status: "settled" },
            { armId: "release", status: "blocked" },
          ],
          summary: "One arm is left.",
        },
      ],
    },
    reply: "followup.proposed",
    payload: { mergeSha: MERGE, settledArms: ["tracker"] },
  },
} satisfies Record<string, Work>;

/** The plan that leaves the files of `work` and a result that lists them. */
function planOf({ files, reports = {} }: Work): Fields {
  const written = Object.entries(files).map(([name, [kind, body]]) => ({
    name,
    body: typeof body === "string" ? body : JSON.stringify(body),
    entry: { artifactId: name, kind, relativePath: name },
  }));
  const result = {
    schema: "jig-worker-result/v1",
    summary: "Done.",
    artifacts: written.map(({ entry }) => entry),
    ...reports,
  };
  return {
    files: {
      ...Object.fromEntries(written.map(({ name, body }) => [name, body])),
      "jig-result.json": JSON.stringify(result),
    },
    stdout: USAGE_LINE,
  };
}

describe.skipIf(skipsIsolation("order kinds"))(
  "every kind of work order",
  () => {
    let suite: Suite;
    let home: Home;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      const first = await installInto(suite, "first");
      expectSpawnExit(first.ran, 0, "jig install");
      home = first;
    }, 60_000);
    afterAll(() => suite?.stop());

    /** Sends the order of `work`, confirms its evidence, and returns the answer and how the session ended. */
    const roundTrip = async (name: string, work: Work, plan = planOf(work)) => {
      planAgent(suite, plan);
      const attempt = newAttempt(suite, name);
      const snapshot = attempt.deliver("evidence.json", work.evidence);
      const session = new Dispatcher(suite, home, attempt.root);
      await session.send(handshake(home, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(attempt.orderOf(work.kind, { ...work.own, snapshot }));
      const first = await session.next();
      if (first?.kind !== "worker.evidence.refresh")
        return { answer: first, ran: await session.ended() };
      await session.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 3,
          snapshot,
        }),
        replyTo: first.id,
      });
      const answer = await session.next();
      return { answer, ran: await session.ended() };
    };

    test.each(Object.entries(WORK) as [string, Work][])(
      "%s is proposed in its own reply",
      async (name, work) => {
        const { answer, ran } = await roundTrip(name, work);
        expectSpawnExit(ran, 0, work.kind);
        expect(answer).toMatchObject({ kind: work.reply, replyTo: "ord-1" });
        const { artifacts, usage, summary, ...own } = answer?.payload ?? {};
        expect(own).toEqual({
          workId: "w7",
          attempt: 3,
          evidenceRevision: 81,
          ...work.payload,
        });
        expect(artifacts).toHaveLength(Object.keys(work.files).length);
        expect(usage).toMatchObject({ inputTokens: 120, outputTokens: 30 });
        expect(summary).toBe("Done.");
      },
    );

    test.each(["corrected", "still malformed"] as const)(
      "a %s follow-up hand-in receives one correction pass",
      async (outcome) => {
        const { followup } = WORK;
        const invalid = planOf({
          ...followup,
          files: {
            "verdict.json": [
              "followup-verdict",
              {
                mergeSha: MERGE,
                settledArms: [
                  { armId: "tracker", status: "settled" },
                  { armId: "release", status: "pending" },
                ],
                summary: "One arm is left.",
              },
            ],
          },
        });
        const plan =
          outcome === "corrected"
            ? { ...invalid, correctedFiles: planOf(followup).files }
            : invalid;
        const { answer, ran } = await roundTrip(outcome, followup, plan);
        const starts = agentLog(suite).filter(
          ({ event }) => event === "started",
        );
        expect(starts).toHaveLength(2);
        expect(starts[1]?.input).toContain("/settledArms/1/status");
        const saved = /refused hand-in saved at ([^;]+);/.exec(ran.stderr)?.[1];
        expect(saved).toBeDefined();
        expect(
          readFileSync(join(saved ?? "", "1-followup-verdict"), "utf8"),
        ).toContain('"status":"pending"');
        if (outcome === "corrected") {
          expectSpawnExit(ran, 0, "corrected hand-in");
          expect(answer).toMatchObject({
            kind: "followup.proposed",
            payload: {
              settledArms: ["tracker"],
              usage: { inputTokens: 240, outputTokens: 60 },
            },
          });
        } else {
          expectSpawnExit(ran, 1, "invalid after correction");
          expect(answer).toMatchObject({
            kind: "worker.refused",
            payload: {
              code: "proposal-mismatch",
              reason: expect.stringContaining("/settledArms/1/status"),
            },
          });
        }
      },
    );

    test("a correction cannot change a readable tracker request", async () => {
      const { followup } = WORK;
      const tracker = (comment: string) => ({
        updates: [
          {
            sourceInstanceId: "forge",
            itemId: "12",
            action: "comment",
            comment,
          },
        ],
      });
      const invalid = planOf({
        ...followup,
        files: {
          ...followup.files,
          "verdict.json": ["followup-verdict", { bad: true }],
          "update.json": ["tracker-update", tracker("Original")],
        },
      });
      const { answer } = await roundTrip("changed-request", followup, {
        ...invalid,
        correctedFiles: planOf({
          ...followup,
          files: {
            ...followup.files,
            "update.json": ["tracker-update", tracker("Changed")],
          },
        }).files,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: {
          reason: expect.stringContaining("changed a readable decision"),
        },
      });
    });

    test("a correction cannot append a tracker write", async () => {
      const { followup } = WORK;
      const comment = {
        sourceInstanceId: "forge",
        itemId: "12",
        action: "comment",
      };
      const transition = {
        sourceInstanceId: "forge",
        itemId: "12",
        action: "state-transition",
        state: "closed",
      };
      const invalid = planOf({
        ...followup,
        files: {
          ...followup.files,
          "update.json": ["tracker-update", { updates: [comment] }],
        },
      });
      const { answer } = await roundTrip("appended-write", followup, {
        ...invalid,
        correctedFiles: planOf({
          ...followup,
          files: {
            ...followup.files,
            "update.json": [
              "tracker-update",
              { updates: [{ ...comment, comment: "Corrected" }, transition] },
            ],
          },
        }).files,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: {
          reason: expect.stringContaining("changed a readable decision"),
        },
      });
    });

    test("a repair hand-in correction cannot add a patch", async () => {
      const { review } = WORK;
      const invalid = planOf({
        ...review,
        reports: { ...review.reports, summary: false },
      });
      const { answer } = await roundTrip("appended-patch", review, {
        ...invalid,
        correctedFiles: planOf({
          ...review,
          files: { ...review.files, "a.patch": ["patch", PATCH] },
        }).files,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: {
          reason: expect.stringContaining("changed a readable decision"),
        },
      });
    });

    test("a correction cannot claim an unreported review fix", async () => {
      const review = {
        ...WORK.review,
        files: { ...WORK.review.files, "a.patch": ["patch", PATCH] },
      } satisfies Work;
      const invalid = planOf({ ...review, reports: { summaryOutcomes: [] } });
      const { answer } = await roundTrip("new-disposition", review, {
        ...invalid,
        correctedFiles: planOf({
          ...review,
          reports: {
            threadOutcomes: [{ ...THREAD, disposition: "fixed" }],
            summaryOutcomes: [],
          },
        }).files,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: {
          reason: expect.stringContaining("changed a readable decision"),
        },
      });
    });

    test.each([
      [
        "tracker-update",
        WORK.followup,
        {
          updates: [
            {
              sourceInstanceId: "forge",
              itemId: "12",
              action: "comment",
              comment: "Done.",
            },
          ],
        },
      ],
      [
        "review-reply",
        WORK.review,
        { replies: [{ ...THREAD, body: "Done." }] },
      ],
    ] as const)(
      "corrects a syntax error in a listed %s without changing its decision",
      async (kind, work, body) => {
        const file = kind === "review-reply" ? "replies.json" : "update.json";
        const good = planOf({
          ...work,
          files: { ...work.files, [file]: [kind, body] },
        });
        const invalid = planOf({
          ...work,
          files: {
            ...work.files,
            [file]: [kind, JSON.stringify(body).replace(/}$/, ",}")],
          },
        });
        const { answer, ran } = await roundTrip(`correct-${kind}`, work, {
          ...invalid,
          correctedFiles: good.files,
        });
        expectSpawnExit(ran, 0, "syntax correction");
        expect(
          agentLog(suite).filter(({ event }) => event === "started"),
        ).toHaveLength(2);
        expect(answer?.kind).toBe(work.reply);
      },
    );

    test("a correction cannot turn a refusal into a proposal", async () => {
      const { pickup } = WORK;
      const { answer } = await roundTrip("declined", pickup, {
        files: {
          "jig-result.json": JSON.stringify({
            schema: "jig-worker-result/v1",
            refused: { code: "not-a-code", reason: "The task is unsafe." },
          }),
        },
        correctedFiles: planOf(pickup).files,
        stdout: USAGE_LINE,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: {
          reason: expect.stringContaining(
            "changed a readable decision in refused",
          ),
        },
      });
    });

    test("the check in the isolation finds an arm the repository defines itself", async () => {
      const { followup } = WORK;
      const [, verdict] = followup.files["verdict.json"];
      const write = (settledArms: readonly unknown[]) => {
        const files = planOf({
          ...followup,
          files: {
            "verdict.json": ["followup-verdict", { ...verdict, settledArms }],
          },
        }).files as Record<string, string>;
        return Object.entries(files)
          .map(([name, body]) => `printf %s '${body}' > "$d/${name}"`)
          .join(" && ");
      };
      // The command as the brief gives it, on files in a directory of its own.
      const check = (settledArms: readonly unknown[]) => ({
        run: [
          "/bin/sh",
          "-c",
          `d=$(mktemp -d) && ${write(settledArms)} && ${HARNESS} check-handin followup.execute "$d" ${MERGE} tracker release`,
        ],
      });
      const { ran } = await roundTrip("own-arms", followup, {
        ...planOf(followup),
        tries: [
          check(verdict.settledArms),
          check([
            ...verdict.settledArms,
            { armId: "website", status: "blocked" },
          ]),
        ],
      });
      expectSpawnExit(ran, 0, "follow-up with checks");
      const log = agentLog(suite);
      const { input } = log.find(({ event }) => event === "started") ?? {};
      expect(input).toContain(`check-handin followup.execute '`);
      expect(input).toContain(`' ${MERGE} tracker release\``);
      expect(input).toContain("`followup.arms`");
      const [valid, foreign] = log.filter(({ event }) => event === "tried");
      expect(valid?.found).toContain("Hand-in format is valid.");
      expect(foreign?.failed).toContain("one that is not owed");
    });

    test("saved hand-ins are private, bounded in size and in number", async () => {
      const { followup } = WORK;
      const [, verdict] = followup.files["verdict.json"];
      const { ran } = await roundTrip("bounded", followup, {
        ...planOf({
          ...followup,
          files: {
            "verdict.json": ["followup-verdict", { ...verdict, summary: 1 }],
            "big.txt": ["evidence", "x".repeat((16 << 20) + 1)],
          },
        }),
      });
      const saved =
        /refused hand-in saved at ([^;]+);/.exec(ran.stderr)?.[1] ?? "";
      expect(readdirSync(saved).toSorted()).toEqual([
        "1-followup-verdict",
        "jig-result.json",
        "reason.txt",
      ]);
      expect(readFileSync(join(saved, "reason.txt"), "utf8")).toContain(
        "2-artifact was too large to keep",
      );
      expect(statSync(saved).mode & 0o777).toBe(0o700);
      for (const name of readdirSync(saved))
        expect(statSync(join(saved, name)).mode & 0o777).toBe(0o600);

      const root = dirname(saved);
      for (let index = 0; index < 30; index += 1) {
        const old = join(root, `handin-old-${index}`);
        mkdirSync(old);
        utimesSync(old, index, index);
      }
      const { ran: next } = await roundTrip("bounded-again", followup, {
        ...planOf(followup),
        files: {},
      });
      const kept = readdirSync(root);
      expect(kept).toHaveLength(20);
      expect(kept).not.toContain("handin-old-0");
      const last = [
        ...next.stderr.matchAll(/refused hand-in saved at ([^;]+);/g),
      ].at(-1)?.[1];
      expect(kept).toContain(basename(last ?? ""));
    });

    test("a refused envelope still leaves its readable files for inspection", async () => {
      const { followup } = WORK;
      const initial = planOf(followup);
      const files = initial.files as Record<string, string>;
      const result = JSON.parse(files["jig-result.json"] ?? "");
      const { ran } = await roundTrip("refused-envelope", followup, {
        ...initial,
        files: {
          ...files,
          "jig-result.json": JSON.stringify({ ...result, summary: false }),
        },
      });
      const saved = /refused hand-in saved at ([^;]+);/.exec(ran.stderr)?.[1];
      expect(saved).toBeDefined();
      expect(
        readFileSync(join(saved ?? "", "1-followup-verdict"), "utf8"),
      ).toContain('"settledArms"');
    });

    test("a pickup is refused with the evidence of another item", async () => {
      const evidence = {
        ...WORK.pickup.evidence,
        tracker: { ...WORK.pickup.evidence.tracker, itemId: "13" },
      };
      const { answer } = await roundTrip("other-item", {
        ...WORK.pickup,
        evidence,
      });
      expect(answer).toMatchObject({
        kind: "worker.refused",
        payload: { reason: "the snapshot is about other work" },
      });
      expect(agentLog(suite)).toEqual([]);
    });

    test("an owner duty has no typed output contract yet, so it is refused", async () => {
      planAgent(suite, planOf(WORK.review));
      const attempt = newAttempt(suite, "owner-duty");
      const session = new Dispatcher(suite, home, attempt.root);
      await session.send(handshake(home, true));
      expect((await session.next())?.kind).toBe("harness.handshake");
      await session.send(
        attempt.orderOf("owner.duty", { dutyKind: "steward" }),
      );
      expect(await session.next()).toMatchObject({
        kind: "worker.refused",
        replyTo: "ord-1",
        payload: { workId: "w7", attempt: 3, code: "version-incompatible" },
      });
      expectSpawnExit(await session.ended(), 4, "owner.duty");
      expect(agentLog(suite)).toEqual([]);
    });

    test.each(["partial", "unexpected", "cancel"] as const)(
      "validates the %s input at the proposal boundary",
      async (tail) => {
        planAgent(suite, planOf(WORK.review));
        const attempt = newAttempt(suite, `proposal-boundary-${tail}`);
        const session = new Dispatcher(suite, home, attempt.root);
        await session.send(handshake(home, true));
        expect((await session.next())?.kind).toBe("harness.handshake");
        await session.send(attempt.orderOf(WORK.review.kind, WORK.review.own));
        const asked = await session.next();
        expect(asked?.kind).toBe("worker.evidence.refresh");
        const answer = JSON.stringify({
          ...message("worker.evidence.updated", {
            workId: "w7",
            attempt: 3,
            snapshot: attempt.deliver("boundary.json", {
              evidenceRevision: 82,
            }),
          }),
          replyTo: asked?.id,
        });
        const matchingCancel = message("worker.cancel", {
          workId: "w7",
          attempt: 3,
          reason: "work-stopped",
          cleanupDeadlineAtMs: Temporal.Now.instant().epochMilliseconds + 1_000,
        });
        const remaining =
          tail === "partial"
            ? '{"kind":'
            : `${JSON.stringify(tail === "cancel" ? matchingCancel : handshake(home, true))}\n`;
        const split = Math.floor(answer.length / 2);
        await session.raw(answer.slice(0, split));
        await session.raw(`${answer.slice(split)}\n${remaining}`);
        const received = await session.next();
        const ran = await session.ended();
        if (tail === "cancel") {
          expect(received).toBeUndefined();
          expectSpawnExit(ran, 10, "a matching cancel before the proposal");
        } else {
          expect(received?.kind).toBe("error");
          expectSpawnExit(ran, 2, "malformed input at the proposal boundary");
          expect(ran.stderr).toContain(
            tail === "partial" ? "partial input frame" : "unexpected frame",
          );
        }
      },
    );

    const { pickup, review, reviewPage, followup } = WORK;
    test.each<[string, Work, string]>([
      [
        "a review with an outcome for an old revision",
        {
          ...review,
          reports: {
            threadOutcomes: [
              { ...THREAD, threadRevision: 1, disposition: "fixed" },
            ],
            summaryOutcomes: [],
          },
        },
        "one for one",
      ],
      [
        "a review page that leaves its finding out",
        {
          ...reviewPage,
          reports: { ...reviewPage.reports, summaryOutcomes: [] },
        },
        "one for one",
      ],
      [
        "a pickup without a pull request's text",
        { ...pickup, files: { "a.patch": ["patch", PATCH] } },
        "takes one pr-draft, not 0",
      ],
      [
        "a follow-up that settles what is not owed",
        { ...followup, own: { ...followup.own, owedArms: ["release"] } },
        "one that is not owed",
      ],
      [
        "a follow-up about another merge",
        {
          ...followup,
          files: {
            "verdict.json": [
              "followup-verdict",
              {
                mergeSha: HEAD,
                settledArms: [{ armId: "tracker", status: "settled" }],
                summary: "Done.",
              },
            ],
          },
        },
        "about another merge",
      ],
    ])("%s is not proposed", async (name, work, reason) => {
      const { answer, ran } = await roundTrip(name.replaceAll(" ", "-"), work);
      expectSpawnExit(ran, 1, name);
      expect(answer?.kind).toBe("worker.refused");
      expect(answer?.payload.code).toBe("proposal-mismatch");
      expect(answer?.payload.reason).toContain(reason);
    });

    describe("with an installed dependency directory", () => {
      let withDependencies: Home;
      beforeAll(async () => {
        const second = await installInto(
          suite,
          "with-dependencies",
          suite.release,
          { extra: ["--dependencies", "node_modules"] },
        );
        expectSpawnExit(second.ran, 0, "jig install --dependencies");
        withDependencies = second;
      }, 60_000);

      const DEPENDENCY = "node_modules/left/index.js";

      /** Runs a conflict order on a worktree that holds an ignored, populated dependency directory. */
      const run = async (name: string, installed: Home) => {
        planAgent(suite, { ...conflictPlan(), reads: [DEPENDENCY] });
        const attempt = newAttempt(suite, name);
        const workspace = join(attempt.root, "worktrees", "w7-a3");
        mkdirSync(join(workspace, "node_modules", "left"), { recursive: true });
        writeFileSync(join(workspace, DEPENDENCY), "module.exports = 1;\n");
        mkdirSync(join(attempt.root, "git", "info"), { recursive: true });
        writeFileSync(
          join(attempt.root, "git", "info", "exclude"),
          "node_modules/\n",
        );
        const session = new Dispatcher(suite, installed, attempt.root);
        await session.send(handshake(installed, true));
        expect((await session.next())?.kind).toBe("harness.handshake");
        await session.send(
          attempt.order({ snapshot: attempt.deliver("evidence.json") }),
        );
        const first = await session.next();
        if (first?.kind !== "worker.evidence.refresh")
          return { answer: first, ran: await session.ended() };
        await session.send({
          ...message("worker.evidence.updated", {
            workId: "w7",
            attempt: 3,
            snapshot: attempt.deliver("refreshed.json"),
          }),
          replyTo: first.id,
        });
        return { answer: await session.next(), ran: await session.ended() };
      };

      test("starts the agent, which reads what was installed", async () => {
        const { answer, ran } = await run("deps-accepted", withDependencies);
        expectSpawnExit(ran, 0, "an order with installed dependencies");
        expect(answer?.kind).toBe("conflict.proposed");
        expect(
          agentLog(suite).find((entry) => entry.event === "read"),
        ).toMatchObject({
          file: DEPENDENCY,
          text: "module.exports = 1;\n",
        });
      });

      test("is refused on an installation that names no dependency directory", async () => {
        const { answer, ran } = await run("deps-unnamed", home);
        expectSpawnExit(ran, 1, "an order with unnamed dependencies");
        expect(answer).toMatchObject({
          kind: "worker.refused",
          payload: { code: "stale-revision" },
        });
        expect(String(answer?.payload.reason)).toContain("ignored by git");
        expect(agentLog(suite)).toEqual([]);
      });
    });

    test("a pickup agent receives base-commit PR template, instructions, and title policy, while a review round does not", async () => {
      const repoDir = join(suite.scratch, "pr-guidance-origin");
      mkdirSync(repoDir, { recursive: true });
      git(repoDir, ["init", "-q", "-b", "main"]);
      git(repoDir, ["config", "user.email", "test@example.com"]);
      git(repoDir, ["config", "user.name", "Test"]);
      git(repoDir, [
        "remote",
        "add",
        "origin",
        "https://forge.example/acme/app.git",
      ]);
      mkdirSync(join(repoDir, ".github"), { recursive: true });
      mkdirSync(join(repoDir, "docs"), { recursive: true });
      mkdirSync(join(repoDir, ".config"), { recursive: true });
      writeFileSync(
        join(repoDir, ".github/pull_request_template.md"),
        "## Base Summary\n<!-- hint -->\n- [ ] Checked\n",
      );
      writeFileSync(
        join(repoDir, "docs/pr-instructions.md"),
        "Base PR rule: state user impact.\n",
      );
      writeFileSync(
        join(repoDir, ".config/jig.yaml"),
        'pull_requests:\n  instructions: docs/pr-instructions.md\n  title_format: pattern\n  title_pattern: "{key}: {summary}"\n  issue_link: refs\n',
      );
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-q", "-m", "base"]);
      const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

      git(repoDir, ["checkout", "-q", "-b", "pr-head"]);
      writeFileSync(
        join(repoDir, ".github/pull_request_template.md"),
        "## Head Override\n",
      );
      writeFileSync(
        join(repoDir, "docs/pr-instructions.md"),
        "Head PR rule: forbidden.\n",
      );
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-q", "-m", "head"]);
      const headSha = git(repoDir, ["rev-parse", "HEAD"]);

      const runWithRepo = async (
        name: string,
        checkoutSha: string,
        work: Work,
        own: Fields,
        evidence: Fields,
      ) => {
        planAgent(suite, planOf(work));
        const root = join(suite.scratch, "attempts", name);
        const worktree = join(root, "worktrees", "w7-a3");
        mkdirSync(join(root, "snapshots"), { recursive: true });
        mkdirSync(join(root, "artifacts", "w7-a3"), { recursive: true });
        git(repoDir, ["worktree", "add", "--detach", worktree, checkoutSha]);
        const body = JSON.stringify({
          snapshotId: "1".repeat(32),
          workId: "w7",
          repo: "acme/app",
          evidenceRevision: 81,
          authorityGeneration: 7,
          observedAtMs: 1_765_900_000_000,
          ...evidence,
        });
        const snapPath = join(root, "snapshots", "evidence.json");
        writeFileSync(snapPath, body, { mode: 0o444 });
        const snapshot = {
          mode: "file-ref",
          snapshotRef: "snapshots/evidence.json",
          snapshotDigest: digestOf(body),
          evidenceRevision: 81,
        };
        const session = new Dispatcher(suite, home, root);
        await session.send(handshake(home, true));
        expect((await session.next())?.kind).toBe("harness.handshake");
        await session.send(
          message(work.kind, {
            workId: "w7",
            attempt: 3,
            authorityGeneration: 7,
            repo: "acme/app",
            snapshot,
            execution: {
              workspaceRef: "worktrees/w7-a3",
              outputDir: "artifacts/w7-a3",
              procedure: "do-item",
              model: "claude-sonnet-4-6",
              deadlineAtMs: Date.now() + 60_000,
            },
            publicationMode: "proposal-only",
            ...own,
          }),
        );
        const first = await session.next();
        expect(first?.kind).toBe("worker.evidence.refresh");
        await session.send({
          ...message("worker.evidence.updated", {
            workId: "w7",
            attempt: 3,
            snapshot,
          }),
          replyTo: first?.id,
        });
        const answer = await session.next();
        return { answer, ran: await session.ended() };
      };

      const pickupRes = await runWithRepo(
        "pr-guidance-pickup",
        baseSha,
        WORK.pickup,
        { itemId: "12", baseSha },
        {
          tracker: {
            sourceInstanceId: "forge",
            itemId: "12",
            issueKey: "ENG-12",
            state: "open",
            labels: [],
            title: "Say hello",
          },
        },
      );
      expectSpawnExit(pickupRes.ran, 0, "pickup with PR guidance");
      expect(pickupRes.answer?.kind).toBe("pickup.proposed");
      const pickupPrompt = agentLog(suite).find(
        (entry) => entry.event === "started",
      )?.input;
      expect(pickupPrompt).toContain("## Base Summary");
      expect(pickupPrompt).toContain("Base PR rule: state user impact.");
      expect(pickupPrompt).toContain("ENG-12: <summary>");
      expect(pickupPrompt).toContain("Refs ENG-12");
      expect(pickupPrompt).not.toContain("Head Override");
      expect(pickupPrompt).not.toContain("Head PR rule");

      const reviewRes = await runWithRepo(
        "pr-guidance-review",
        headSha,
        WORK.review,
        { prNumber: 7, headSha, threads: [THREAD] },
        {
          pr: {
            prNumber: 7,
            branch: "pr-head",
            headSha,
            baseSha,
            mergeableState: "clean",
          },
        },
      );
      expectSpawnExit(reviewRes.ran, 0, "review without PR guidance");
      expect(reviewRes.answer?.kind).toBe("review.proposed");
      const reviewPrompt = agentLog(suite).find(
        (entry) => entry.event === "started",
      )?.input;
      expect(reviewPrompt).not.toContain("## Base Summary");
      expect(reviewPrompt).not.toContain("Base PR rule: state user impact.");
      expect(reviewPrompt).not.toContain("## Head Override");
    });
  },
);
