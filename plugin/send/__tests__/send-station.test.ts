/**
 * `jig send followup@…|pickup@…|drive@… answer <key> --approve|--choose`
 * to a need's decision other than a drive's park: read from this machine's
 * newest line, bound to the digest the person read, and written as the
 * comment a person could type on the need's pull request or forge issue.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type {
  LineNeed,
  LineSnapshot,
} from "../../dispatch/lib/dashboard-contract.ts";
import { pullDoc } from "../../ask/__tests__/ask-fixtures.ts";
import { buildLine } from "../../dispatch/lib/line.ts";
import { input, PATH, report } from "../../dispatch/__tests__/line-fixtures.ts";
import { writeLine } from "../../dispatch/lib/line-store.ts";
import {
  stationContextOf,
  stationDecision,
} from "../../dispatch/lib/line-station.ts";
import { keyedDecision, stationChoice } from "../lib/answer-station.ts";
import {
  settleStationAnswers,
  type StationPorts,
} from "../../dispatch/lib/station-answers.ts";
import type { CommentLike } from "../../skills/drive-pr/scripts/lib/answer-forms.ts";
import { ok, failed } from "../../shared/outcome.ts";
import type { Action } from "../../dispatch/lib/types.ts";
import { decodeMarker } from "../../shared/records/envelope.ts";
import {
  pullRequest,
  REPO,
  type SendWorld,
  sendWorld,
} from "./send-fixtures.ts";

let current: SendWorld | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

function needOf(
  action: Action & { cause: LineNeed["cause"] },
  fields: Partial<LineNeed>,
): LineNeed {
  const decision = stationDecision(
    action,
    stationContextOf(REPO, { tracker: { adapter: "github" } }),
  );
  if (decision === null) throw new TypeError("the fixture frames no decision");
  const pr = /^PR #(\d+)$/.exec(action.target);
  return {
    cause: action.cause,
    stage: "followup",
    repo: REPO,
    target: action.target,
    pr: pr === null ? null : Number(pr[1]),
    item: pr === null ? action.target : null,
    url: null,
    title: null,
    since: "2026-11-12T10:00:00.000Z",
    reason: action.reason,
    decisions: [decision],
    notified: null,
    workspaces: [],
    ...fields,
  };
}

const FAILED = needOf(
  {
    stage: "notify",
    target: "PR #12",
    record: "forge",
    reason: "failed follow-up",
    cause: "followup-failed",
    evidence: { marker: 41, record: "20261112T101301Z-33c6fa5f" },
  },
  { url: `https://github.com/${REPO}/pull/12` },
);

const STALLED = needOf(
  {
    stage: "notify",
    target: "#513",
    record: "tracker",
    reason: "stalled pickup",
    cause: "stalled",
    evidence: { state: "In Progress" },
  },
  { stage: "pickup", url: `https://github.com/${REPO}/issues/513` },
);

function line(needs: LineNeed[]): LineSnapshot {
  return {
    version: 1,
    runId: "2026-11-12T10-00-00-000Z-1-aaaaaaaa",
    startedAt: "2026-11-12T10:00:00.000Z",
    finishedAt: "2026-11-12T10:01:00.000Z",
    exitStatus: 0,
    apply: true,
    applyWithheld: null,
    intervalMs: 300_000,
    longestTickMs: 60_000,
    plugin: "1.2.3",
    accounts: [],
    lastAccount: null,
    sessions: [],
    needs,
    queue: [],
    ready: [],
    repos: [],
  } as unknown as LineSnapshot;
}

function world(): SendWorld {
  current = sendWorld();
  writeLine(line([FAILED, STALLED]), "{}", current.state);
  pullRequest(current, 12, [], []);
  current.api(`repos/${REPO}/issues/513/comments`, []);
  return current;
}

/** The bodies of the comments the send posted, with where each went. */
function posted(w: SendWorld): Array<{ path: string; body: string }> {
  return w.writes().map((args) => ({
    path: args.find((a) => a.includes("/comments")) ?? "",
    body: (args.find((a) => a.startsWith("body=")) ?? "").slice(5),
  }));
}

const FOLLOWUP = `followup@${REPO}#12`;
const DIGEST = FAILED.decisions[0]?.digest ?? "";

describe("jig send … answer to a need's decision", () => {
  it("prints the decision's digest, the option in full and the command to send on a dry run, writing nothing", async () => {
    const w = world();
    const dry = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--approve",
      "--dry-run",
    ]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain(DIGEST);
    expect(dry.stdout).toContain("Run it again (the recommended option)");
    expect(dry.stdout).toContain(
      `jig send ${FOLLOWUP} answer followup --approve --decision ${DIGEST}`,
    );
    expect(w.writes()).toEqual([]);
  });

  it("shows why the same recommended option can belong to a different need", async () => {
    const w = world();
    const casesOfNeed: Pick<Action, "cause" | "target" | "evidence">[] = [
      {
        cause: "stalled",
        target: "#513",
        evidence: {
          state: "In Progress",
          url: `https://github.com/${REPO}/issues/513`,
        },
      },
      { cause: "followup-failed", target: "PR #12", evidence: { marker: 41 } },
      { cause: "followup-stale", target: "PR #13", evidence: { marker: 42 } },
      {
        cause: "followup-failed",
        target: "PR #14",
        evidence: { marker: 43, retryFollowupNeed: true },
      },
    ];
    const actions: Action[] = casesOfNeed.map((facts) => ({
      stage: "notify",
      record: "forge",
      reason: "a stopped station",
      ...facts,
    }));
    const snapshot = buildLine(
      input({
        reports: [report({ slug: REPO, actions })],
        inputs: new Map([
          [
            PATH,
            {
              drives: [],
              known: [],
              links: { itemsOf: () => [], prsOf: () => [] },
              sessions: { ok: true, source: "test", workspaces: [] },
              tracker: { adapter: "github" },
            },
          ],
        ]),
      }),
    );
    writeLine(snapshot, "{}", w.state);
    pullRequest(w, 13, [], []);
    pullRequest(w, 14, [], []);

    const shown = await w.jig(["dispatch", "line", "--json"]);
    expectSpawnExit(shown, 0);
    const needs: LineNeed[] = JSON.parse(shown.stdout).value.line.needs;
    const cases = [
      [
        "#513",
        "pickup",
        "stalled",
        "Release the claim",
        "No session holds the item",
      ],
      [
        "PR #12",
        "followup",
        "followup-failed",
        "Run it again",
        "stopped without asking a person anything",
      ],
      [
        "PR #13",
        "followup",
        "followup-stale",
        "Run it again",
        "No session is joined to the claim",
      ],
      [
        "PR #14",
        "followup",
        "followup-failed",
        "Run it again",
        "policy requires your authorization",
      ],
    ] as const;
    for (const [target, stage, cause, option, why] of cases) {
      const need = needs.find((entry) => entry.target === target);
      expect(need).toMatchObject({ repo: REPO, stage, cause, question: null });
      const address = `${stage}@${REPO}#${need?.pr ?? need?.item?.slice(1)}`;
      const decision = need?.decisions[0];
      expect(decision?.answer).toMatchObject({
        address,
        framedBy: "dispatcher",
      });
      expect(decision?.decision?.call.why).toContain(why);
      const dry = await w.send([
        address,
        "answer",
        stage,
        "--choose",
        option,
        "--dry-run",
      ]);
      expectSpawnExit(dry, 0);
      expect(dry.stdout).toContain(`decision   ${decision?.digest}`);
      expect(dry.stdout).toContain(
        `option     ${option} (the recommended option)`,
      );
      expect(dry.stdout).toContain(`--decision ${decision?.digest}`);
    }
    expect(w.writes()).toEqual([]);
  });

  it("accepts the answer that starts a follow-up held by unreportable terminals", async () => {
    const w = world();
    const need: Action = {
      stage: "notify",
      target: "PR #12",
      record: "forge",
      reason: "the follow-up waits on terminals the runtime cannot report",
      cause: "needs-person",
      evidence: { workspace: "/work/merged-12", stage: "followup" },
    };
    const framed = stationDecision(
      need as Action & { cause: "needs-person" },
      stationContextOf(REPO, { tracker: { adapter: "github" } }),
    );
    writeLine(
      line([
        needOf(need as Action & { cause: "needs-person" }, {
          stage: "followup",
          workspace: "/work/merged-12",
        }),
      ]),
      "{}",
      w.state,
    );
    const dry = await w.send([
      FOLLOWUP,
      "answer",
      "terminals",
      "--approve",
      "--dry-run",
    ]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain(`decision   ${framed?.digest}`);
    expect(dry.stdout).toContain(
      "Ignore the terminals: start the follow-up (the recommended option)",
    );
    expect(w.writes()).toEqual([]);
  });

  it("writes the answer the tick reads on the pull request, bound to the digest", async () => {
    const w = world();
    const sent = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "leave it to me",
      "--decision",
      DIGEST,
    ]);
    expectSpawnExit(sent, 0);
    const [first] = posted(w);
    expect(first?.path).toContain(`repos/${REPO}/issues/12/comments`);
    expect(first?.body.split("\n")[0]).toBe(
      `answer followup: choose I'll handle it — hide this card [${DIGEST}]`,
    );
    const read = decodeMarker(
      first?.body ?? "",
      "jig-send-answer",
      "drive-answer",
    );
    expect(read.ok && read.value.payload).toMatchObject({
      decision: DIGEST,
      choice: { option: "I'll handle it — hide this card", form: "choose" },
    });
  });

  it("answers a pickup's decision on its forge issue", async () => {
    const w = world();
    const digest = STALLED.decisions[0]?.digest ?? "";
    const sent = await w.send([
      `pickup@${REPO}#513`,
      "answer",
      "pickup",
      "--approve",
      "--decision",
      digest,
    ]);
    expectSpawnExit(sent, 0);
    expect(posted(w)[0]?.path).toContain(`repos/${REPO}/issues/513/comments`);
  });

  it("refuses words, a stale or missing digest, an option the decision does not offer, a key it has not, and --all, writing nothing", async () => {
    const w = world();
    const refusals: Array<[string[], string]> = [
      [[FOLLOWUP, "answer", "followup", "run", "it"], "not words"],
      [[FOLLOWUP, "answer", "followup", "--approve"], "--dry-run"],
      [
        [
          FOLLOWUP,
          "answer",
          "followup",
          "--approve",
          "--decision",
          "0123456789ab",
        ],
        "its facts changed",
      ],
      [
        [
          FOLLOWUP,
          "answer",
          "followup",
          "--choose",
          "Merge it",
          "--decision",
          DIGEST,
        ],
        "names no option",
      ],
      [[FOLLOWUP, "answer", "pickup", "--approve"], "its keys are followup"],
      [[FOLLOWUP, "answer", "--all", "--approve"], "by its key"],
    ];
    for (const [args, says] of refusals) {
      const r = await w.send(args);
      expectSpawnExit(r, 1, args.join(" "));
      expect(r.stderr).toContain(says);
    }
    expect(w.writes()).toEqual([]);
  });
});

describe("a hidden follow-up decision", () => {
  const action: Action = {
    stage: "notify",
    target: "PR #12",
    record: "forge",
    cause: "followup-failed",
    reason: "failed follow-up",
    evidence: { marker: 41, record: "20261112T101301Z-33c6fa5f" },
  };

  function comment(
    body: string,
    number: number,
    author = "maintainer",
  ): CommentLike {
    return {
      body,
      at: `2026-11-12T11:00:0${number}.000Z`,
      author,
      association: "OWNER",
      authorRepositoryWriter: true,
      url: `https://github.com/${REPO}/pull/12#issuecomment-${number}`,
    };
  }

  async function hiddenWorld() {
    const w = world();
    w.api(
      `repos/${REPO}/pulls/12`,
      pullDoc(12, {
        state: "closed",
        merged: true,
        merged_at: "2026-11-12T10:00:00.000Z",
      }),
    );
    const comments: CommentLike[] = [];
    const releases: Array<[number, number | null]> = [];
    const unused = async () => failed("refused", "unexpected station step");
    const ports: StationPorts = {
      self: "maintainer",
      issueRepository: REPO,
      comments: async () => ok(comments),
      trackerComments: async () =>
        failed("unreadable", "unexpected tracker read"),
      rerunFollowup: async (pr, marker) => {
        releases.push([pr, marker]);
        return ok("released");
      },
      doneFollowup: unused,
      releasePickup: unused,
      detachCheckout: unused,
      rearmDrive: unused,
      clearRecord: unused,
    };
    // Give the original choice the ordinary jig send marker, as its author
    // shares the dispatcher's forge identity.
    const sent = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "Leave it to me",
      "--note",
      "after the fix",
      "--decision",
      DIGEST,
    ]);
    expectSpawnExit(sent, 0);
    comments.push(comment(posted(w)[0]?.body ?? "", 1));
    async function tick(): Promise<LineSnapshot> {
      const reportEntry = report({ slug: REPO, actions: [{ ...action }] });
      await settleStationAnswers(
        REPO,
        reportEntry,
        stationContextOf(REPO, { tracker: { adapter: "github" } }),
        ports,
        w.state,
      );
      const snapshot = buildLine(input({ reports: [reportEntry] }));
      writeLine(snapshot, "{}", w.state);
      return snapshot;
    }
    const hidden = await tick();
    expect(hidden.needs).toEqual([]);
    expect(hidden.answeredHolds).toHaveLength(1);
    return { w, comments, releases, tick, hidden };
  }

  it("answers the hidden decision and releases the follow-up claim on the next tick", async () => {
    const { w, comments, releases, tick } = await hiddenWorld();
    const sent = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "Run it again",
      "--decision",
      DIGEST,
    ]);
    expectSpawnExit(sent, 0);
    comments.push(comment(posted(w)[1]?.body ?? "", 2));
    await tick();
    expect(releases).toEqual([[12, 41]]);
  });

  it("lets the tracker user who hid it restore a same-name disambiguated card", () => {
    const decision = FAILED.decisions[0];
    if (decision === undefined) throw new TypeError("no decision");
    const held = {
      ...decision,
      answers: [
        {
          author: "Maintainer (u-maintainer)",
          at: "2026-11-12T11:00:01.000Z",
          url: "https://example.test/comment/1",
          choice: {
            option: "I'll handle it — hide this card",
            recommended: true,
            form: "approve" as const,
          },
        },
      ],
    };
    if (held.digest === undefined) throw new TypeError("no decision digest");
    const request = {
      verb: "answer" as const,
      all: false as const,
      key: "followup",
      form: { kind: "choose" as const, option: "Bring this card back" },
      decision: held.digest,
    };
    const sender = {
      login: "Maintainer",
      id: "u-maintainer",
      writesAs: "Maintainer",
      dryRun: true,
    };
    expect(
      stationChoice(
        { name: `followup@${REPO}#12` } as never,
        request,
        sender,
        held,
        { author: "Maintainer (u-maintainer)", at: "2026-11-12T11:00:01.000Z" },
      ).ok,
    ).toBe(true);
    expect(
      stationChoice(
        { name: `followup@${REPO}#12` } as never,
        request,
        { ...sender, id: "u-other" },
        held,
        { author: "Maintainer (u-maintainer)", at: "2026-11-12T11:00:01.000Z" },
      ).ok,
    ).toBe(false);
  });

  it("previews the hold and brings the original decision back without releasing the claim", async () => {
    const { w, comments, releases, tick } = await hiddenWorld();
    const restore = [
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "Bring this card back",
    ];
    const ask = await w.jig(["ask", FOLLOWUP]);
    expectSpawnExit(ask, 0);
    expect(ask.stdout).toContain("Bring this card back");
    expect(ask.stdout).toContain("maintainer");
    const dry = await w.send([...restore, "--dry-run"]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain("maintainer");
    expect(dry.stdout).toContain(comments[0]?.at ?? "");
    expect(dry.stdout).toContain("after the fix");
    expect(posted(w)).toHaveLength(1);
    const sent = await w.send([...restore, "--decision", DIGEST]);
    expectSpawnExit(sent, 0);
    comments.push(comment(posted(w)[1]?.body ?? "", 2));
    const visible = await tick();
    expect(visible.answeredHolds).toEqual([]);
    expect(visible.needs[0]?.decisions[0]?.digest).toBe(DIGEST);
    expect(visible.needs[0]?.decisions[0]?.options).toEqual(
      FAILED.decisions[0]?.options,
    );
    expect(releases).toEqual([]);
    const refused = await w.send([...restore, "--dry-run"]);
    expectSpawnExit(refused, 1);
    expect(refused.stderr).toContain("listed");
  });

  it("binds an answer to the hidden framing when another decision shares its key", async () => {
    const { w, hidden } = await hiddenWorld();
    const listed = needOf(
      { ...action, cause: "followup-failed", evidence: { marker: 42 } },
      {},
    );
    writeLine({ ...hidden, needs: [listed] }, "{}", w.state);
    const prefix = [FOLLOWUP, "answer", "followup"];
    const ambiguous = await w.send([...prefix, "--approve", "--dry-run"]);
    expectSpawnExit(ambiguous, 1);
    expect(ambiguous.stderr).toContain(DIGEST);
    const direct = await w.send([
      ...prefix,
      "--approve",
      "--decision",
      DIGEST,
      "--dry-run",
    ]);
    expectSpawnExit(direct, 0);
    expect(direct.stdout).toContain("after the fix");
    const restore = await w.send([
      ...prefix,
      "--choose",
      "Bring this card back",
      "--dry-run",
    ]);
    expectSpawnExit(restore, 0);
    expect(restore.stdout).toContain(DIGEST);
  });

  it("ignores stale and unrelated withdrawals and keeps each person's own hold", async () => {
    const { w, comments, releases, tick } = await hiddenWorld();
    const held = `answer followup: choose Leave it to me [${DIGEST}]\nnote followup: after the fix`;
    const restore = (digest: string) =>
      `answer followup: choose Bring this card back [${digest}]`;
    comments.push(
      comment(held, 2, "other-owner"),
      comment(restore("0123456789ab"), 3, "other-owner"),
      comment(restore(DIGEST), 4, "unrelated-owner"),
    );
    expect((await tick()).answeredHolds?.[0]?.heldBy?.author).toBe(
      "maintainer",
    );
    const sent = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "Bring this card back",
      "--decision",
      DIGEST,
    ]);
    expectSpawnExit(sent, 0);
    comments.push(comment(posted(w)[1]?.body ?? "", 5));
    expect((await tick()).answeredHolds?.[0]?.heldBy?.author).toBe(
      "other-owner",
    );
    const refused = await w.send([
      FOLLOWUP,
      "answer",
      "followup",
      "--choose",
      "Bring this card back",
      "--dry-run",
    ]);
    expectSpawnExit(refused, 1);
    expect(refused.stderr).toContain("other-owner hid this card");
    comments.push(comment(restore(DIGEST), 6, "other-owner"));
    expect((await tick()).needs[0]?.decisions[0]?.answers).toBeUndefined();
    expect(releases).toEqual([]);
    comments.push(
      comment(`answer followup: approve [${DIGEST}]`, 7, "unrelated-owner"),
    );
    await tick();
    expect(releases).toEqual([[12, 41]]);
  });

  it("reports when the address has no listed or hidden decision", async () => {
    const w = world();
    writeLine(line([]), "{}", w.state);
    for (const choice of ["Run it again", "Bring this card back"]) {
      const result = await w.send([
        FOLLOWUP,
        "answer",
        "followup",
        "--choose",
        choice,
        "--dry-run",
      ]);
      expectSpawnExit(result, 1);
      expect(result.stderr).toContain(FOLLOWUP);
      expect(result.stderr).toContain("no listed or hidden");
    }
    expect(w.writes()).toEqual([]);
  });

  it("matches station decision keys case-sensitively when two keys differ only in letter case", async () => {
    const baseDecision = FAILED.decisions[0];
    if (baseDecision === undefined) throw new Error("missing fixture decision");
    const upper = {
      ...baseDecision,
      key: "PRRT_kwDOExample01AbC4N",
      digest: "aaaaaaaaaaaa",
    };
    const lower = {
      ...baseDecision,
      key: "PRRT_kwDOExample01AbC4n",
      digest: "bbbbbbbbbbbb",
    };
    const pairNeed: LineNeed = {
      ...FAILED,
      decisions: [upper, lower],
    };

    const selectedUpper = keyedDecision([{ need: pairNeed }], {
      verb: "answer",
      all: false,
      key: upper.key,
      form: { kind: "approve" },
    });
    expect(typeof selectedUpper).toBe("object");
    expect(
      typeof selectedUpper === "object" ? selectedUpper.decision.key : null,
    ).toBe(upper.key);
    expect(
      typeof selectedUpper === "object" ? selectedUpper.decision.digest : null,
    ).toBe("aaaaaaaaaaaa");

    const selectedLower = keyedDecision([{ need: pairNeed }], {
      verb: "answer",
      all: false,
      key: lower.key,
      form: { kind: "approve" },
    });
    expect(typeof selectedLower).toBe("object");
    expect(
      typeof selectedLower === "object" ? selectedLower.decision.key : null,
    ).toBe(lower.key);
    expect(
      typeof selectedLower === "object" ? selectedLower.decision.digest : null,
    ).toBe("bbbbbbbbbbbb");

    const wrongCase = keyedDecision([{ need: pairNeed }], {
      verb: "answer",
      all: false,
      key: "prrt_kwdoexample01abc4n",
      form: { kind: "approve" },
    });
    expect(wrongCase).toBeUndefined();

    const twin = { ...upper, digest: "cccccccccccc" };
    const ambiguous = keyedDecision(
      [{ need: { ...FAILED, decisions: [upper, twin] } }],
      { verb: "answer", all: false, key: upper.key, form: { kind: "approve" } },
    );
    expect(typeof ambiguous).toBe("string");
    expect(ambiguous).toContain(`multiple decisions keyed ${upper.key}`);
    const byDigest = keyedDecision(
      [{ need: { ...FAILED, decisions: [upper, twin] } }],
      {
        verb: "answer",
        all: false,
        key: upper.key,
        decision: "cccccccccccc",
        form: { kind: "approve" },
      },
    );
    expect(typeof byDigest === "object" ? byDigest.decision.digest : null).toBe(
      "cccccccccccc",
    );

    const w = world();
    writeLine(line([pairNeed]), "{}", w.state);
    const dry = await w.send([
      FOLLOWUP,
      "answer",
      upper.key,
      "--approve",
      "--dry-run",
    ]);
    expectSpawnExit(dry, 0);
    expect(dry.stdout).toContain("aaaaaaaaaaaa");
    expect(dry.stdout).not.toContain("bbbbbbbbbbbb");

    const missing = await w.send([
      FOLLOWUP,
      "answer",
      "prrt_kwdoexample01abc4n",
      "--approve",
      "--dry-run",
    ]);
    expectSpawnExit(missing, 1);
    expect(missing.stderr).toContain(upper.key);
    expect(missing.stderr).toContain(lower.key);
  });
});
