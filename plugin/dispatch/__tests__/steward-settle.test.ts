import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { numberKeys } from "../../skills/do-item/scripts/lib/tracker/keys.ts";
import type {
  CanonicalState,
  Issue,
  Tracker,
} from "../../skills/do-item/scripts/lib/tracker/port.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import type { ReadRecord } from "../lib/launches.ts";
import { stationDecision } from "../lib/line-station.ts";
import { closeStateDb } from "../lib/state.ts";
import { needFacts } from "../lib/steward-backlog.ts";
import {
  keepStewardRun,
  stewardRecords,
  submitStewardRecords,
  type StewardDigest,
  type StewardRecord,
} from "../lib/steward.ts";
import { applyStewardSettle } from "../lib/steward-settle.ts";
import type { RepoObservation } from "../lib/tick-observe.ts";
import type { Action } from "../lib/types.ts";

const REPO = "example/repo";
const TARGET = "#7";
const PR = "PR #9";
const URL = `https://github.com/${REPO}/pull/9`;
const PRIVATE = "The words only the steward wrote";
const ROOTS: string[] = [];
const RECORDS = [
  { kind: "settle", action: "link", target: TARGET, pr: PR, reason: PRIVATE },
  {
    kind: "settle",
    action: "release",
    target: TARGET,
    pr: null,
    reason: PRIVATE,
  },
] as const satisfies readonly StewardRecord[];

afterEach(() => {
  for (const root of ROOTS.splice(0)) {
    closeStateDb(root);
    rmSync(root, { force: true, recursive: true });
  }
});

interface Scenario {
  body?: string;
  permission?: string;
  autonomy?: string;
  merged?: boolean;
  unpushed?: number;
  uncommitted?: number;
  liveHolder?: boolean;
  liveProcess?: boolean;
  openOnClaimBranch?: boolean;
  recoveryRelaunch?: boolean;
  pickupEnded?: "startup" | "transient" | "permanent";
  commentFailsOnce?: boolean;
  transitionResponseLost?: boolean;
  conflictingWorkflowLabels?: boolean;
  stale?: boolean;
  claimChangedAfterLaunch?: boolean;
  retainedOpen?: boolean;
  /** A pull request on the claim's branch that opened after the observation. */
  openedSince?: boolean;
  /** Linked only through the forge's closing references. */
  linkedSince?: boolean;
  remit?: string[];
}
function fixture(record: (typeof RECORDS)[number], scenario: Scenario = {}) {
  const root = mkdtempSync(join(tmpdir(), "steward-settle-"));
  ROOTS.push(root);
  const updatedAt = scenario.claimChangedAfterLaunch
    ? "2026-01-01T11:00:00Z"
    : "2026-01-01T10:00:00Z";
  const issue = {
    state: { name: "Working", type: "started" },
    assignee: "factory",
    updatedAt,
    labels: [],
    nativeType: null,
  } as unknown as Issue;
  const states: Record<string, string> = {
    in_progress: "Working",
    pr_open: "In review",
    todo: "Ready",
    done: "Done",
  };
  const writes: string[] = [];
  const comments: string[] = [];
  let failedOnce = false;
  const tracker = {
    getIssue: async () => ({ ...issue }),
    transition: async (_key, state) => {
      writes.push(state);
      issue.state = { name: states[state] ?? state, type: "started" };
      if (scenario.conflictingWorkflowLabels)
        issue.conflictingWorkflowLabels = true;
      if (scenario.transitionResponseLost)
        throw new Error("move response lost");
    },
    postComment: async (_key, body) => {
      // The write reached the tracker but its answer was lost.
      comments.push(body);
      if (scenario.commentFailsOnce && !failedOnce) {
        failedOnce = true;
        throw new Error("comment response lost");
      }
    },
    issueComments: async () => ({
      uuid: TARGET,
      comments: comments.map((body) => ({
        body,
        createdAt: updatedAt,
        trusted: true,
      })),
    }),
    stateName: (state: CanonicalState) => states[state] ?? null,
  } satisfies Pick<
    Tracker,
    "getIssue" | "transition" | "postComment" | "issueComments" | "stateName"
  >;
  const action: Action = {
    stage: "notify",
    cause: scenario.pickupEnded === undefined ? "stalled" : "pickup-ended",
    target: TARGET,
    record: "tracker",
    reason: "stalled",
    evidence: {
      ...(scenario.pickupEnded === undefined ? {} : { record: "local-launch" }),
      state: "Working",
      idleSince: updatedAt,
      claimUpdatedAt: updatedAt,
    },
  };
  const actions = [action];
  const digest: StewardDigest = {
    version: 1,
    repo: REPO,
    remit: ["settle"],
    drives: [],
    queue: [],
    needs: [],
    passes: [],
    failures: [],
    load: null,
    backlog: [
      {
        kind: scenario.pickupEnded === undefined ? "stalled" : "pickup-ended",
        target: TARGET,
        facts: needFacts(action),
      },
    ],
    targets: [
      {
        target: TARGET,
        workspace: {
          ok: false,
          failure: { code: "unreadable", reason: "no workspace in digest" },
        },
        checks: ok([]),
        lastPass: null,
        pullRequests: ok(
          record.action === "release" && !scenario.retainedOpen
            ? []
            : [
                {
                  number: 9,
                  url: URL,
                  state: "OPEN",
                  headRefName: "feature",
                  createdAt: updatedAt,
                  launch: null,
                  launchProvenance: "unknown",
                },
              ],
        ),
      },
    ],
  };
  if (scenario.stale) action.evidence.claimUpdatedAt = "2026-01-01T11:00:00Z";
  const unplaced: Array<{ reason: string }> = [];
  const keys = numberKeys(REPO);
  const state = {
    root,
    machine: {
      steward: { enabled: true, remit: scenario.remit ?? ["settle"] },
    },
    records: [
      {
        state: {
          kind: "ended",
          exit: {
            at: "2026-01-01T10:30:00Z",
            ...(scenario.pickupEnded === "startup"
              ? { startup: "breaker" }
              : {}),
          },
        },
        result: scenario.pickupEnded === "startup" ? null : "failed",
        report:
          scenario.pickupEnded === "transient" ||
          scenario.pickupEnded === "permanent"
            ? {
                by: "agent",
                report: {
                  cause: "tool-failed",
                  concluded:
                    scenario.pickupEnded === "transient"
                      ? "The tracker request timed out."
                      : "The tracker credential lacks permission.",
                },
              }
            : null,
        record: {
          id: "local-launch",
          createdAt: "2026-01-01T09:00:00Z",
          repo: REPO,
          action: "pickup",
          released: false,
          item: TARGET,
          workspace: { path: root, branch: "feature" },
          claimedItems: [TARGET],
        },
      } as unknown as ReadRecord,
    ],
  } as unknown as ApplyState;
  const initial = state.records[0];
  if (scenario.recoveryRelaunch && initial?.state.kind === "ended") {
    initial.record.id = "original-launch";
    state.records.push({
      ...initial,
      record: {
        ...initial.record,
        id: "local-launch",
        createdAt: "2026-01-01T10:31:00Z",
        relaunchOf: initial.record.id,
      },
      state: {
        ...initial.state,
        exit: { ...initial.state.exit, at: "2026-01-01T11:00:00Z" },
      },
    });
  }
  const observation = {
    tracked: {
      tracker,
      keys,
      issueRepository: REPO,
      claimed: [{ key: TARGET, state: "Working", updatedAt }],
    },
    forge: {
      openReadable: true,
      linkTexts: scenario.openOnClaimBranch
        ? [
            {
              number: 9,
              url: URL,
              headRefName: "feature",
              body: "",
              closing: [],
            },
          ]
        : [],
    },
    join: { keys, branchPattern: "{key_lower}-{slug}" },
    held: new Set<number>(),
    opened: {
      repo: { slug: REPO, path: root },
      report: { actions, unplaced },
      values: { autonomy: { max_level: scenario.autonomy ?? "unattended" } },
      section: {
        adopt: { authors: [] },
        identity: "factory",
        states: ["todo"],
      },
    },
  } as unknown as RepoObservation;
  const reads: NonNullable<Parameters<typeof applyStewardSettle>[5]> = {
    forge: async ([, path]) => {
      return ok(
        path?.endsWith("/permission")
          ? { permission: scenario.permission ?? "write" }
          : {
              number: 9,
              state: scenario.merged ? "closed" : "open",
              merged: scenario.merged === true,
              body: scenario.body ?? `Closes ${TARGET}`,
              user: { login: "writer" },
              head: { repo: { full_name: REPO } },
              base: { repo: { full_name: REPO } },
            },
      );
    },
    openPulls: async (_slug, asked) => {
      expect(asked?.closingReferences).toBe(true);
      const pull = {
        number: 9,
        url: URL,
        title: "",
        body: "",
        closingIssuesReferences: [],
      };
      if (scenario.openedSince)
        return ok([{ ...pull, headRefName: "feature" }]);
      if (scenario.linkedSince)
        return ok([
          {
            ...pull,
            headRefName: "other",
            closingIssuesReferences: [{ number: 7, repository: REPO }],
          },
        ]);
      return ok([]);
    },
    tree: () => ({
      kind: "read",
      head: "abcdef",
      unpushed: scenario.unpushed ?? 0,
      uncommitted: scenario.uncommitted ?? 0,
    }),
    sessions: async () => ({
      ok: true,
      source: "fixture",
      workspaces: scenario.liveHolder
        ? [
            {
              id: "holding",
              path: root,
              branch: "feature",
              items: [TARGET],
              prs: [],
              agents: [
                { id: "agent", state: "working", agentType: null, since: null },
              ],
              unverifiableTerminals: 0,
              comment: "",
              unread: null,
              name: "",
            },
          ]
        : [],
    }),
    branch: () => ({ ok: true, stdout: "feature" }),
    holder: async () => ({ held: scenario.liveProcess ?? false }),
  };
  keepStewardRun("run", digest, 0, root);
  expect(submitStewardRecords("run", [record], root).ok).toBe(true);
  const readRecord = () => {
    const [kept] = stewardRecords(REPO, root);
    if (kept?.value.kind !== "settle")
      throw new Error("settle record did not read");
    return { kept, record: kept.value };
  };
  return {
    observation,
    writes,
    comments,
    unplaced,
    action,
    readRecord,
    async apply() {
      const current = readRecord();
      await applyStewardSettle(
        state,
        observation,
        current.kept,
        current.record,
        digest,
        reads,
      );
    },
  };
}

describe("the tick checks a steward settlement", () => {
  it.each([
    [{ body: "Closes #70" }, "does not link #7"],
    [{ body: "Refs #7" }, "configured issue-link form"],
    [{ permission: "read" }, "author is not trusted"],
  ])("refuses incomplete link evidence (%p)", async (scenario, reason) => {
    const f = fixture(RECORDS[0], scenario);
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
    expect(f.unplaced).toEqual([
      expect.objectContaining({ reason: expect.stringContaining(reason) }),
    ]);
  });

  it("writes the fixed audit for a link and never copies its reason", async () => {
    const f = fixture(RECORDS[0]);
    await f.apply();
    expect(f.writes).toEqual(["pr_open"]);
    expect(f.comments).toHaveLength(1);
    expect(f.comments[0]).toContain("settle link");
    expect(f.comments[0]).toContain("To reverse");
    expect(f.comments[0]).toContain(`<!-- do-item-pr: ${URL} -->`);
    expect(f.comments[0]).not.toContain(PRIVATE);
  });

  it("reconciles an accepted audit whose response was lost without repeating the move or comment", async () => {
    const f = fixture(RECORDS[0], { commentFailsOnce: true });
    await f.apply();
    expect(f.readRecord().kept.effect).toStartWith("settle-comment:");
    await f.apply();
    expect(f.writes).toEqual(["pr_open"]);
    expect(f.comments).toHaveLength(1);
    expect(f.readRecord().kept.effect).toBe("settled:link");
  });

  it("keeps an uncertain state move pending without claiming its audit", async () => {
    const f = fixture(RECORDS[0], { transitionResponseLost: true });
    await f.apply();
    expect(f.readRecord().kept.effect).toStartWith("settle-moving:");
    expect(f.comments).toEqual([]);
    await f.apply();
    expect(f.writes).toEqual(["pr_open"]);
    expect(f.comments).toEqual([]);
    expect(f.readRecord().kept.effect).toStartWith("settle-moving:");
  });

  it("keeps a partially applied tracker label change pending instead of publishing a settled audit", async () => {
    const f = fixture(RECORDS[0], {
      transitionResponseLost: true,
      conflictingWorkflowLabels: true,
    });
    await f.apply();
    await f.apply();
    expect(f.writes).toEqual(["pr_open"]);
    expect(f.comments).toEqual([]);
    expect(f.readRecord().kept.effect).toStartWith("settle-moving:");
    expect(f.unplaced).toContainEqual(
      expect.objectContaining({
        reason: expect.stringContaining("conflicting workflow labels"),
      }),
    );
  });

  it("refuses release when the claim's tree holds an unpushed commit", async () => {
    const f = fixture(RECORDS[1], { unpushed: 1 });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
    expect(f.unplaced).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("unpushed commits"),
      }),
    ]);
  });

  it("refuses release when retained handoff evidence names an open PR", async () => {
    const f = fixture(RECORDS[1], { retainedOpen: true });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.unplaced).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("open pull request #9"),
      }),
    ]);
  });

  it.each<[Scenario, string]>([
    [{ openedSince: true }, "open pull request #9"],
    [{ linkedSince: true }, "open pull request #9"],
    [{ liveProcess: true }, "a process has the claim's working tree open"],
  ])("refuses a stalled release on %p", async (scenario, reason) => {
    const f = fixture(RECORDS[1], scenario);
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
    expect(f.unplaced).toContainEqual(
      expect.objectContaining({ reason: expect.stringContaining(reason) }),
    );
  });

  it("leaves a framed need at attended autonomy", async () => {
    const f = fixture(RECORDS[0], { autonomy: "attended" });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.action.evidence.settleNeed).toContain("requires a person");
    expect(f.readRecord().kept.effect).toStartWith("settle-need:");
  });

  it("names a merged pull request for a person without moving the item", async () => {
    const f = fixture(RECORDS[0], { merged: true });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.action.evidence.settleNeed).toContain(URL);
  });

  it("does not use an older launch to release a more recent claim by the same person", async () => {
    const f = fixture(RECORDS[1], { claimChangedAfterLaunch: true });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.unplaced).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("current claim could not be tied"),
      }),
    ]);
  });

  it("keeps a proposal from acting on a later change to the claim", async () => {
    const f = fixture(RECORDS[0], { stale: true });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
  });
});

describe("the tick checks release of a pickup that ended", () => {
  it.each(["startup", "transient"] as const)(
    "releases a current local claim after %s failure",
    async (pickupEnded) => {
      const f = fixture(RECORDS[1], { pickupEnded });
      await f.apply();
      expect(f.writes).toEqual(["todo"]);
      expect(f.comments).toHaveLength(1);
      expect(f.comments[0]).toContain("The claim came from this host");
      expect(f.comments[0]).toContain("To reverse");
      expect(f.comments[0]).not.toContain(PRIVATE);
    },
  );

  it("uses the original claim when the routine relaunch failed", async () => {
    const f = fixture(RECORDS[1], {
      pickupEnded: "transient",
      recoveryRelaunch: true,
    });
    await f.apply();
    expect(f.writes).toEqual(["todo"]);
    expect(f.comments).toHaveLength(1);
  });

  it.each([
    [{ uncommitted: 1 }, "uncommitted changes"],
    [{ unpushed: 1 }, "unpushed commits"],
    [{ liveHolder: true }, "session holds the work"],
    [{ liveProcess: true }, "a process has the claim's working tree open"],
    [{ openOnClaimBranch: true }, "open pull request #9"],
    [{ retainedOpen: true }, "open pull request #9"],
  ])(
    "refuses a release with evidence of held work (%p)",
    async (scenario, reason) => {
      const f = fixture(RECORDS[1], { pickupEnded: "startup", ...scenario });
      await f.apply();
      expect(f.writes).toEqual([]);
      expect(f.comments).toEqual([]);
      expect(f.unplaced).toContainEqual(
        expect.objectContaining({ reason: expect.stringContaining(reason) }),
      );
    },
  );

  it("keeps a non-transient tool failure for a person", async () => {
    const f = fixture(RECORDS[1], { pickupEnded: "permanent" });
    await f.apply();
    expect(f.writes).toEqual([]);
    expect(f.comments).toEqual([]);
  });

  it.each<Scenario>([{ autonomy: "attended" }, { remit: [] }])(
    "keeps release as a framed need when policy does not allow it (%p)",
    async (scenario) => {
      const f = fixture(RECORDS[1], { pickupEnded: "startup", ...scenario });
      await f.apply();
      expect(f.writes).toEqual([]);
      expect(f.comments).toEqual([]);
      expect(f.action.evidence.settleNeed).toContain("a person");
      expect(
        stationDecision(
          { ...f.action, cause: "pickup-ended" },
          { slug: REPO, carriedBy: () => [], itemsOnForge: true },
        )?.decision?.alreadyDone,
      ).toContain(String(f.action.evidence.settleNeed));
      expect(f.readRecord().kept.effect).toStartWith("settle-need:");
    },
  );
});
