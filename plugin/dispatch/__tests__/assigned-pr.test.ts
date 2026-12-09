/**
 * jig dispatch with served PR assignment: an open same-repository pull request
 * with no drive ledger assigned to a served person's forge login
 * (`serve[].forge`) is armed like a `drive` label — regardless of author, age
 * (`dispatch.adopt.within`), bot/automation idleness, or
 * `dispatch.adopt.trusted_automation: false` — while respecting `jig:hold`
 * (with the labels on),
 * `dispatch.labels.only_labeled`, same-repository checks, existing ledgers,
 * and once-per-head arming.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  labeled,
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  driveRuns,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";

const config = (dispatch = "", extra = "") => `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
${extra}dispatch:
${dispatch || "  labels: { enabled: true }"}
`;

const LABELS_ON = config("  labels: { enabled: true }");
const LABELS_OFF = config("  labels: { enabled: false }");
const ONLY_LABELED = config("  labels: { enabled: true, only_labeled: true }");
const EXCLUDE_TRUSTED = config(
  "  labels: { enabled: true }\n  adopt:\n    enabled: true\n    trusted_automation: false",
  'pull_requests:\n  trusted_automation: ["dependabot[bot]"]\n',
);

const SERVE = [{ name: "Alex", forge: ["alex"], tracker: { github: "alex" } }];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => isoFromMs(currentMs() - ms);

function pull(
  number: number,
  options: {
    author?: string;
    bot?: boolean;
    assignees?: string[];
    updatedAt?: string;
    isCrossRepository?: boolean;
    headRefOid?: string;
    labels?: string[];
  } = {},
) {
  const base = openPr(number, `feature/${number}`, {
    ...(options.headRefOid === undefined
      ? {}
      : { headRefOid: options.headRefOid }),
  });
  const withLabels =
    options.labels === undefined ? base : labeled(base, ...options.labels);
  return {
    ...withLabels,
    author: {
      login: options.author ?? "teammate",
      is_bot: options.bot === true,
    },
    assignees: (options.assignees ?? []).map((login) => ({ login })),
    isDraft: false,
    updatedAt: options.updatedAt ?? ago(30 * DAY),
    ...(options.isCrossRepository === undefined
      ? { isCrossRepository: false }
      : { isCrossRepository: options.isCrossRepository }),
  };
}

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

function fixture(yaml: string, serve: typeof SERVE | undefined = SERVE): World {
  const w = world();
  current = w;
  w.setConfig(yaml);
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    serve === undefined ? {} : { serve },
  );
  return w;
}

async function tick(w: World, args: string[] = []): Promise<TickReceipt> {
  const r = await w.dispatch([...args, "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const rearms = (r: TickReceipt) =>
  (r.repos[0]?.actions ?? []).filter((a) => a.stage === "rearm");

describe("served pull-request assignment", () => {
  it("arms a teammate's old PR and a healthy bot's PR when assigned to a served login, ignoring adopt.within and trusted_automation: false", async () => {
    const w = fixture(EXCLUDE_TRUSTED);
    w.setPrs("open", [
      // Teammate PR updated 30 days ago (outside 168h adopt.within), assigned case-insensitively.
      pull(8, {
        author: "teammate",
        assignees: ["Alex"],
        updatedAt: ago(30 * DAY),
      }),
      // Healthy bot PR listed in trusted_automation while adopt.trusted_automation is false.
      {
        ...pull(9, {
          author: "app/dependabot",
          bot: true,
          assignees: ["alex"],
          updatedAt: ago(30 * DAY),
        }),
        statusCheckRollup: [],
      },
      // Unassigned teammate PR: not armed.
      pull(10, { author: "teammate", assignees: [], updatedAt: ago(HOUR) }),
      // Assigned to someone not in serve[].forge (even the dispatcher's own login): not armed.
      pull(11, {
        author: "teammate",
        assignees: ["drive-bot"],
        updatedAt: ago(HOUR),
      }),
      // Held PR assigned to served login: not armed.
      pull(12, {
        author: "teammate",
        assignees: ["alex"],
        labels: ["jig:hold"],
      }),
      // Fork PR assigned to served login: not armed.
      pull(13, {
        author: "contributor",
        assignees: ["alex"],
        isCrossRepository: true,
      }),
      // Already has a converged drive ledger: ledger governs, not re-armed by assignment.
      pull(14, { author: "teammate", assignees: ["alex"] }),
    ]);
    for (const n of [8, 9, 10, 11, 12, 13]) w.setComments(n, []);
    w.setComments(14, [
      ledgerComment(
        1401,
        stoppedLedger(14, 0, { verifiedSha: "a".repeat(40) }),
      ),
    ]);

    const receipt = await tick(w);
    const planned = rearms(receipt);
    expect(planned.map((a) => a.target)).toEqual(["PR #8", "PR #9"]);
    expect(planned[0]?.reason).toContain("pull request assignment");
    expect(planned[0]?.reason).toContain("assigned to served login Alex");
    expect(planned[0]?.evidence).toMatchObject({ assignedTo: "Alex" });
    expect(planned[1]?.evidence).toMatchObject({ assignedTo: "alex" });
  }, 60_000);

  it("does not arm an assigned PR when dispatch.labels.only_labeled is true and it carries no dispatch label", async () => {
    const w = fixture(ONLY_LABELED);
    w.setPrs("open", [pull(8, { author: "teammate", assignees: ["alex"] })]);
    w.setComments(8, []);

    expect(rearms(await tick(w))).toEqual([]);
  }, 60_000);

  it("does not arm an assigned PR when no serve entry names the assignee", async () => {
    const w = fixture(LABELS_ON, [
      { name: "Bea", forge: ["bea"], tracker: { github: "bea" } },
    ]);
    w.setPrs("open", [
      pull(8, { author: "teammate", assignees: ["drive-bot"] }),
    ]);
    w.setComments(8, []);

    expect(rearms(await tick(w))).toEqual([]);
  }, 60_000);

  it("arms once per head commit, works without dispatch labels and through the pr list fallback, and skips launch on fresh-read unassignment", async () => {
    const w = fixture(LABELS_OFF);
    // Exercise the gh pr list fallback (which must request assignees and isCrossRepository).
    writeFileSync(join(w.dir, "repository-query-fail"), "");
    const botPr = {
      ...pull(8, {
        author: "app/dependabot",
        bot: true,
        assignees: ["alex"],
        updatedAt: ago(30 * DAY),
      }),
      statusCheckRollup: [],
    };
    w.setPrs("open", [botPr]);
    w.setComments(8, []);
    const ws = join(w.root, "ws-8");
    mkdirSync(ws, { recursive: true });
    w.setWorkspaces([{ branch: "feature/8", linkedPR: 8, path: ws }]);

    // Launch must succeed without requiring unresolved-threads queries (threads-8 does not exist).
    const first = await tick(w, ["--apply"]);
    const [launched] = first.repos[0]?.launches ?? [];
    expect(launched).toMatchObject({ action: "rearm", outcome: "launched" });
    await waitFor("the exit", () => exitWritten(w, launched?.record ?? ""));
    expect(driveRuns(w)).toHaveLength(1);

    // Same head is not armed a second time.
    const second = await tick(w, ["--apply"]);
    expect(second.repos[0]?.launches).toEqual([]);
    expect(driveRuns(w)).toHaveLength(1);

    // Moving the head while unassigned arms nothing.
    w.setPrs("open", [
      pull(8, {
        author: "app/dependabot",
        bot: true,
        assignees: [],
        headRefOid: "d".repeat(40),
      }),
    ]);
    expect(rearms(await tick(w))).toEqual([]);
  }, 90_000);

  it("does not arm an assigned PR when its head repository is unknown", async () => {
    const w = fixture(LABELS_ON);
    const { isCrossRepository: _unknown, ...withoutHeadRepo } = pull(8, {
      author: "teammate",
      assignees: ["alex"],
    });
    w.setPrs("open", [withoutHeadRepo]);
    w.setComments(8, []);

    expect(rearms(await tick(w))).toEqual([]);
  }, 60_000);
});
