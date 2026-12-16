/**
 * The evidence on the line as a whole (`line-evidence.ts`): a line written
 * before it reads unchanged, one record in a form this release cannot read
 * leaves the rest of the line standing, and each piece of work gathers what
 * the tick already read into one record.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCatalog } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";
import {
  type HeadCheck,
  type MergeFacts,
  readiness,
  type ReadyRules,
} from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import type {
  LineNeed,
  LineReady,
  LineSession,
  LineSnapshot,
} from "../lib/dashboard-contract.ts";
import { withEvidence } from "../lib/line-evidence.ts";
import type { LineWork } from "../lib/line-evidence-contract.ts";
import { mergeLine } from "../lib/line-merge.ts";
import { readLine, writeLine } from "../lib/line-store.ts";
import { buildLine, type RepoLineInput } from "../lib/line.ts";
import type { RepoEvidence } from "../lib/repo-evidence.ts";
import { closeStateDb } from "../lib/state.ts";
import { input, NOW, PATH, REPO, report } from "./line-fixtures.ts";

const HEAD = "a".repeat(40);

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jig-line-evidence-"));
});
afterEach(() => {
  closeStateDb(root);
  rmSync(root, { recursive: true, force: true });
});

const stored = (line: unknown): LineSnapshot => {
  writeLine(line as LineSnapshot, "{}", root);
  const read = readLine(root);
  if (!read.ok || read.value === null) throw new Error("the line did not read");
  return read.value;
};

const work = (fields: Partial<LineWork> = {}): LineWork => ({
  repo: REPO,
  pr: 7,
  item: "ENG-4",
  observedAt: NOW,
  priority: { value: "unset", readAt: NOW },
  head: HEAD,
  base: null,
  areas: [],
  diff: { files: 1, additions: 2, deletions: 0 },
  rounds: [],
  roundsOmitted: 0,
  intervals: [{ kind: "active", from: NOW, to: null }],
  intervalsOmitted: false,
  gaps: [],
  ...fields,
});

const need = (fields: Partial<LineNeed> = {}): LineNeed => ({
  cause: "parked",
  stage: "rearm",
  repo: REPO,
  target: "PR #7",
  pr: 7,
  item: null,
  url: null,
  title: null,
  since: NOW,
  reason: "parked",
  decisions: [],
  notified: null,
  workspaces: [],
  ...fields,
});

const check = (state: HeadCheck["state"]): HeadCheck => ({
  name: "build",
  app: "ci",
  required: true,
  state,
  startedAt: NOW,
});
/** A converged pull request that only its checks keep from Ready to merge. */
const facts = (checks: HeadCheck[]): MergeFacts => ({
  number: 7,
  slug: REPO,
  head: HEAD,
  verifiedSha: HEAD,
  converged: true,
  held: false,
  draft: false,
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  mergeQueue: false,
  reviewDecision: "APPROVED",
  authorAssociation: "MEMBER",
  labels: [],
  unresolvedThreads: 0,
  checks,
  reviews: [],
  requested: [],
  methods: { squash: true, merge: false, rebase: false },
  partial: null,
});
const rules = (requiredChecks: string[] | null): ReadyRules => ({
  reviewerApp: null,
  reviewerCheck: /review/i,
  ciHoldLabel: null,
  requiredChecks,
});

describe("reading a line", () => {
  it("reads a version-1 line written before the evidence unchanged", () => {
    const before = buildLine(input());
    expect(before.version).toBe(1);
    const read = stored(before);
    expect(read).toEqual(JSON.parse(JSON.stringify(before)));
    for (const field of ["work"]) expect(read).not.toHaveProperty(field);
  });

  it("leaves out only the evidence it cannot read", () => {
    const round = {
      round: 1,
      head: HEAD,
      at: NOW,
      newComments: 0,
      unresolved: null,
      buildFailed: false,
      conflict: false,
    };
    const read = stored({
      ...buildLine(input()),
      needs: [
        need({
          decisions: [
            {
              key: "k",
              kind: "finding",
              lines: [],
              question: null,
              recommendation: null,
              decisionClass: null,
              questionRecord: { id: 4 } as never,
            },
          ],
        }),
      ],
      work: [
        work(),
        // A null that no gap explains would be shown as nothing at all.
        work({ pr: 8, rounds: [{ ...round, gaps: [] }] }),
        work({
          pr: 9,
          rounds: [
            { ...round, gaps: [{ field: "unresolved", reason: "not read" }] },
          ],
        }),
        "not a record",
      ],
    });
    expect(read.work?.map((w) => w.pr)).toEqual([7, 9]);
    expect(read.needs[0]?.decisions[0]).toMatchObject({ key: "k" });
    expect(read.needs[0]?.decisions[0]).not.toHaveProperty("questionRecord");
    // A shorter list says that it is one, on the repository it is short of.
    expect(read.repos[0]?.notes.at(-1)).toContain(
      "1 of its work records did not read",
    );
    expect(stored({ ...buildLine(input()), work: 4 })).not.toHaveProperty(
      "work",
    );
  });
});

describe("gathering a repository's work", () => {
  const evidence = (fields: Partial<RepoEvidence> = {}): RepoEvidence => ({
    open: new Map([
      [
        7,
        {
          number: 7,
          url: "https://forge.example/acme/app/pull/7",
          title: "A change",
          headRefName: "work",
          headRefOid: HEAD,
          additions: 30,
          deletions: 4,
          changedFiles: 2,
        },
      ],
    ]),
    openMissing: "the listing lacks it",
    files: new Map([[7, ["src/api/list.ts"]]]),
    filesMissing: new Map(),
    catalog: parseCatalog({
      areas: { api: { paths: ["src/api/**"], reviewRisk: "high" } },
    }),
    catalogMissing: "no catalog",
    holds: [],
    holdsMissing: "",
    priorities: new Map([["ENG-4", "urgent"]]),
    ...fields,
  });
  const inputs = (
    fields: Partial<RepoLineInput> = {},
  ): ReadonlyMap<string, RepoLineInput> =>
    new Map([
      [
        PATH,
        {
          drives: [],
          known: [],
          sessions: {} as RepoLineInput["sessions"],
          evidence: evidence(),
          links: {
            itemsOf: (pr) => (pr === 7 ? ["ENG-4"] : []),
            prsOf: (key) => (key === "ENG-4" ? [{ number: 7, url: "" }] : []),
          },
          ...fields,
        },
      ],
    ]);
  const session = (fields: Partial<LineSession>): LineSession =>
    ({
      repo: REPO,
      launch: "alive",
      pr: null,
      item: null,
      samples: [],
      ...fields,
    }) as LineSession;
  const gathered = (
    line: Partial<LineSnapshot>,
    fields: Partial<RepoLineInput> = {},
    before: LineSnapshot | null = null,
    at = NOW,
  ) =>
    withEvidence({ ...buildLine(input()), ...line }, before, {
      reports: [report()],
      inputs: inputs(fields),
      at,
    });

  it("gives one record to the item, its pull request and its session", () => {
    const line = gathered({
      sessions: [session({ item: "ENG-4" })],
      needs: [need({ cause: "needs-person" })],
    });
    expect(line.work).toEqual([
      work({
        priority: { value: "urgent", readAt: NOW },
        areas: [{ key: "api", highRisk: true }],
        diff: { files: 2, additions: 30, deletions: 4 },
        intervals: [{ kind: "waiting", from: NOW, to: null }],
      }),
    ]);
  });

  it("explains every fact it does not hold", () => {
    const [alone] =
      gathered({ sessions: [session({ item: "ENG-9" })] }).work ?? [];
    expect(alone).toMatchObject({
      pr: null,
      item: "ENG-9",
      priority: null,
      head: null,
      areas: null,
      diff: null,
    });
    expect(alone?.gaps.map((g) => [g.field, g.reason])).toEqual([
      ["priority", "the tracker read did not say"],
      ["head", "no pull request is open for it yet"],
      ["areas", "no pull request is open for it yet"],
      ["diff", "no pull request is open for it yet"],
    ]);
  });

  it("keeps what was read of the same head when this tick's reads fell short", () => {
    const first = gathered({ needs: [need()] });
    const listed = evidence().open.get(7);
    if (listed === undefined) throw new Error("no listing");
    const { additions: _a, ...unsized } = listed;
    const short = (head: string) =>
      gathered(
        { needs: [need()] },
        {
          evidence: evidence({
            open: new Map([[7, { ...unsized, headRefOid: head }]]),
            files: new Map(),
            filesMissing: new Map([[7, "the tick reached its read limit"]]),
            priorities: new Map(),
          }),
        },
        first,
        "2026-11-03T16:50:00.000Z",
      ).work?.[0];
    expect(short(HEAD)).toMatchObject({
      priority: { value: "urgent", readAt: NOW },
      areas: [{ key: "api", highRisk: true }],
      diff: { files: 2, additions: 30, deletions: 4 },
      gaps: [
        {
          field: "priority",
          reason: "as an earlier tick read it: the tracker read did not say",
        },
        {
          field: "areas",
          reason:
            "as an earlier tick read it: its changed files did not read: the tick reached its read limit",
        },
        {
          field: "diff",
          reason:
            "as an earlier tick read it: the forge's listing did not say how large it is",
        },
      ],
    });
    const moved = short("b".repeat(40));
    expect([moved?.areas, moved?.diff]).toEqual([null, null]);
    expect(moved?.gaps.map((g) => g.field)).toEqual([
      "priority",
      "areas",
      "diff",
    ]);
  });

  it("says that a head kept through a failed listing is an earlier tick's", () => {
    const first = gathered({ needs: [need()] });
    const openMissing = "the pull requests cannot be read: the forge is down";
    const [kept] =
      gathered(
        { needs: [need()] },
        {
          evidence: evidence({
            open: new Map(),
            files: new Map(),
            openMissing,
          }),
        },
        first,
        "2026-11-03T16:50:00.000Z",
      ).work ?? [];
    expect([kept?.head, kept?.diff?.files]).toEqual([HEAD, 2]);
    expect(kept?.gaps).toEqual(
      ["head", "areas", "diff"].map((field) => ({
        field,
        reason: `as an earlier tick read it: ${openMissing}`,
      })),
    );
  });

  it("tells waiting on checks from waiting on an approval or a person", () => {
    const waits = (card: Partial<LineReady>) =>
      gathered({
        ready: [
          {
            repo: REPO,
            pr: 7,
            head: HEAD,
            place: "stay",
            waitingFor: null,
            act: null,
            conditions: [],
            ...card,
          } as unknown as LineReady,
        ],
      }).work?.[0]?.intervals[0]?.kind;
    // The predicate's own words for a check that is running or not yet posted.
    for (const [checks, requiredChecks] of [
      [[check("pending")], null],
      [[], ["build"]],
    ] as const) {
      const { waitsOn } = readiness(
        facts([...checks]),
        rules(requiredChecks === null ? null : [...requiredChecks]),
      );
      if (waitsOn.kind !== "waiting") throw new Error("it waits on a person");
      expect(waits({ waitingFor: waitsOn.for })).toBe("ci");
    }
    expect(waits({ waitingFor: "the forge" })).toBe("waiting");
    expect(waits({ place: "ready", act: "approve" })).toBe("review");
    expect(waits({ place: "ready", act: "merge" })).toBe("waiting");
  });

  it("keeps a repository's work where this tick gathered no evidence of it", () => {
    const first = gathered({ needs: [need()] });
    const { evidence: _none, ...unread } = inputs().get(PATH) as RepoLineInput;
    const line = withEvidence(
      { ...buildLine(input()), needs: [need()] },
      first,
      {
        reports: [report()],
        inputs: new Map([[PATH, unread]]),
        at: "2026-11-03T16:50:00.000Z",
      },
    );
    expect(line.work).toEqual(first.work);
  });

  it("keeps another repository's work when a tick read only some", () => {
    const other = { slug: "acme/other", path: "/srv/work/other" };
    const fresh = gathered({ needs: [need()] });
    const repo = fresh.repos[0];
    if (repo === undefined) throw new Error("no repository");
    const before: LineSnapshot = {
      ...fresh,
      repos: [...fresh.repos, { ...repo, ...other }],
      work: [work({ pr: 3 }), work({ repo: "acme/other", pr: 5 })],
    };
    const merged = mergeLine(
      before,
      fresh,
      [{ path: PATH }, { path: other.path }],
      "kept",
    );
    expect(merged.work?.map((w) => [w.repo, w.pr])).toEqual([
      ["acme/other", 5],
      [REPO, 7],
    ]);
  });
});
