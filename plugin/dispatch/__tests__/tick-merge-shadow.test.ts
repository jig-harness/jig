/**
 * A delegated merge policy in shadow mode: an apply tick admits exactly as
 * the merging stage does and, where that stage would send the merge, records
 * what it would do instead, marked as a shadow's. The stage runs in a child
 * (`merge-stage-child.ts`) whose home is the test's, so whether it wrote a
 * pause file or a merge journal entry is read from there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import { parseMergePolicy } from "../lib/merge-policy.ts";
import { markShadow, shadowVerdict } from "../lib/merge-shadow.ts";
import { unreadable } from "../lib/merge-transport-app.ts";
import type { RecordRead } from "../lib/types.ts";
import type {
  MergeStageResult,
  MergeStageScenario,
} from "./merge-stage-child.ts";

const CHILD = join(import.meta.dir, "merge-stage-child.ts");
const HEAD = "a".repeat(40);
const SOURCE = "delegated merge at example/project";
const SHADOW_SOURCE = "shadow delegated merge at example/project";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

function stage(scenario: MergeStageScenario): MergeStageResult {
  const home = mkdtempSync(join(tmpdir(), "jig-merge-stage-"));
  homes.push(home);
  const checkout = join(home, "checkout");
  mkdirSync(checkout);
  const run = Bun.spawnSync(
    [process.execPath, CHILD, JSON.stringify(scenario)],
    {
      cwd: checkout,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        JIG_HOME: join(home, ".jig"),
        JIG_USER_LAYER: "off",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(run, 0);
  const result = JSON.parse(run.stdout.toString()) as MergeStageResult;
  // A record that names a path names it in this run's home.
  for (const record of result.records)
    record.detail = record.detail.replaceAll(home, "<home>");
  return result;
}

function details(records: readonly RecordRead[]): string[] {
  return records.map((r) => r.detail);
}

describe("a shadow policy with an eligible candidate", () => {
  test("records what it would merge, and never calls the merge transport", () => {
    const shadow = stage({ mode: "shadow", identity: false });
    expect(shadow.transport).toBe(0);
    expect(shadow.authority).toBe(0);
    expect(shadow.records).toEqual([
      {
        record: "forge",
        source: SHADOW_SOURCE,
        detail: `would merge PR #7 at ${HEAD} under class routine; no merge App is configured, so its eligibility and branch protection were not checked`,
        ok: true,
        shadow: true,
      },
    ]);
    // The same candidate is one the merging stage sends.
    const merging = stage({ mode: "merge", identity: true });
    expect(merging.transport).toBe(1);
    expect(merging.records.some((r) => r.shadow === true)).toBe(false);
  });

  test("writes nothing a merge writes: no pause file, no journal entry, no need", () => {
    for (const authority of ["allow", "refuse"] as const) {
      const shadow = stage({ mode: "shadow", identity: true, authority });
      expect(shadow.transport).toBe(0);
      expect(shadow.pauseFile).toBe(false);
      expect(shadow.journal).toBe(false);
      expect(shadow.actions).toEqual([]);
    }
  });

  test("with an App named, checks the App and protection and records their answer", () => {
    const allowed = stage({
      mode: "shadow",
      identity: true,
      authority: "allow",
    });
    expect(allowed.authority).toBe(1);
    expect(details(allowed.records)).toEqual([
      `would merge PR #7 at ${HEAD} under class routine; the merge App and branch protection would allow it`,
    ]);
    const refused = stage({
      mode: "shadow",
      identity: true,
      authority: "refuse",
    });
    expect(refused.authority).toBe(1);
    expect(details(refused.records)).toEqual([
      `would merge PR #7 at ${HEAD} under class routine; the merge App or branch protection would refuse it: the configured merge App is not an eligible installation of this repository`,
    ]);
  });
});

describe("a shadow whose App check did not read", () => {
  test.each([
    [
      "no answer",
      "unreachable",
      "(unreachable): GitHub did not answer in time",
    ],
    [
      "an answer that does not read",
      "unreadable",
      "(invalid): GitHub returned an unreadable merge App answer",
    ],
  ] as const)(
    "records %s as a failed read, not a refusal",
    (_why, authority, says) => {
      const shadow = stage({ mode: "shadow", identity: true, authority });
      expect(shadow.transport).toBe(0);
      expect(shadow.records).toEqual([
        {
          record: "forge",
          source: SHADOW_SOURCE,
          detail: `would merge PR #7 at ${HEAD} under class routine, but the merge App and branch protection checks did not read ${says}`,
          ok: false,
          shadow: true,
        },
      ]);
    },
  );
});

describe("a shadow stage that stops on a defect", () => {
  test("still marks what it recorded before", () => {
    const shadow = stage({
      mode: "shadow",
      identity: false,
      earlier: true,
      change: "summary-throws",
    });
    expect(shadow.threw).toBe("the summary read broke");
    expect(shadow.records).toEqual([
      {
        record: "forge",
        source: SHADOW_SOURCE,
        detail: "PR #6 has no fresh evidence at the certified head",
        ok: false,
        shadow: true,
      },
    ]);
  });
});

describe("a shadow policy refuses as the merging stage does", () => {
  test.each([
    ["class selection", "commit-type", "no delegated merge class selects"],
    ["evidence", "moved-head", "has no fresh evidence at the certified head"],
    ["labels on the pull request", "pr-label", "refuses the security label"],
    ["labels on the linked item", "item-label", "refuses the security label"],
    ["paths", "refused-path", "refuses changes to infra/network.tf"],
    ["hold labels", "hold-label", "has the jig:hold hold label"],
    ["the host's stop", "host-paused", "merge.pause"],
  ] as const)("%s", (_family, change, says) => {
    const merging = stage({ mode: "merge", identity: true, change });
    const shadow = stage({ mode: "shadow", identity: false, change });
    expect(merging.transport).toBe(0);
    expect(shadow.transport).toBe(0);
    expect(details(merging.records).join("\n")).toContain(says);
    expect(details(shadow.records)).toEqual(details(merging.records));
    expect(merging.records.every((r) => r.source === SOURCE)).toBe(true);
    expect(
      shadow.records.every(
        (r) => r.source === SHADOW_SOURCE && r.shadow === true,
      ),
    ).toBe(true);
    expect(shadow.actions).toEqual(merging.actions);
  });
});

describe("a shadow verdict", () => {
  const grant = {
    className: "routine",
    head: HEAD,
    method: "squash" as const,
    checks: ["gates"],
    certificate: { head: HEAD, at: "2026-12-05T12:10:00.000Z" },
  };
  const repo = { slug: "example/project", path: "/w", defaultBranch: "main" };
  const bound = { deadline: 0, signal: new AbortController().signal };
  const attempt = { pr: 7, grant, workflowChanges: true, readStartedAt: 0 };

  test("is stale past the admission window, before and after the App check", async () => {
    const never = async () => {
      throw new Error("the App check ran on stale evidence");
    };
    expect(
      await shadowVerdict(repo, null, attempt, bound, never, () => 60_000),
    ).toBeNull();
    let now = 1_000;
    const slow = async () => {
      now = 61_000;
      return ok(undefined);
    };
    expect(
      await shadowVerdict(
        repo,
        { appId: 17, installationId: 42 },
        attempt,
        bound,
        slow,
        () => now,
      ),
    ).toBeNull();
  });

  test("asks the App check for the change's workflow permission", async () => {
    const asked: unknown[] = [];
    const verdict = await shadowVerdict(
      repo,
      { appId: 17, installationId: 42 },
      attempt,
      bound,
      async (...args) => {
        asked.push(args);
        return {
          ok: false,
          failure: outboundFailure("unreachable", "GitHub did not answer"),
        };
      },
      () => 1_000,
    );
    expect(asked).toEqual([
      [repo, { appId: 17, installationId: 42 }, true, bound],
    ]);
    expect(verdict).toEqual({
      detail: `would merge PR #7 at ${HEAD} under class routine, but the merge App and branch protection checks did not read (unreachable): GitHub did not answer`,
      ok: false,
    });
  });

  test("tells a refusal from a check that did not read", async () => {
    const answered = (failure: ReturnType<typeof outboundFailure>) =>
      shadowVerdict(
        repo,
        { appId: 17, installationId: 42 },
        attempt,
        bound,
        async () => ({ ok: false, failure }),
        () => 1_000,
      );
    for (const failure of [
      outboundFailure("unauthorized", "the App may bypass the rules"),
      outboundFailure("not-found", "the App is not installed"),
      outboundFailure("invalid", "the default branch requires a merge queue"),
    ])
      expect(await answered(failure)).toEqual({
        detail: `would merge PR #7 at ${HEAD} under class routine; the merge App or branch protection would refuse it: ${failure.reason}`,
        ok: true,
      });
    for (const failure of [
      outboundFailure("rate-limited", "the quota is spent"),
      outboundFailure("too-costly", "the read costs too much"),
      outboundFailure("server-fault", "GitHub failed"),
      unreadable("GitHub returned unreadable classic branch protection")
        .failure,
    ])
      expect(await answered(failure)).toMatchObject({ ok: false });
  });

  test("marks only the stage's own records from where it began", () => {
    const records: RecordRead[] = [
      { record: "forge", source: SOURCE, detail: "older", ok: false },
      { record: "tracker", source: "tracker", detail: "other", ok: true },
      { record: "forge", source: SOURCE, detail: "newer", ok: false },
    ];
    markShadow(records, 1, "example/project");
    expect(records).toEqual([
      { record: "forge", source: SOURCE, detail: "older", ok: false },
      { record: "tracker", source: "tracker", detail: "other", ok: true },
      {
        record: "forge",
        source: SHADOW_SOURCE,
        detail: "newer",
        ok: false,
        shadow: true,
      },
    ]);
  });
});

describe("pull_requests.merge.mode", () => {
  const classes = [
    {
      name: "routine",
      max_size: "small",
      max_changed_lines: 200,
      required_checks: ["gates"],
      reviewer_check: "AI review",
    },
  ];
  const identity = { app_id: 17, installation_id: 42 };
  const values = (merge: Record<string, unknown>) => ({
    pull_requests: { merge: { classes, ...merge } },
    review: { reviewer_app: "example-review" },
  });

  test("defaults to merge, which requires the App identity", () => {
    const parsed = parseMergePolicy(values({ identity }));
    expect(parsed).toMatchObject({
      ok: true,
      value: { mode: "merge", identity: { appId: 17, installationId: 42 } },
    });
    expect(parseMergePolicy(values({ mode: "merge" }))).toMatchObject({
      ok: false,
      failure: {
        code: "invalid-merge-policy",
        reason:
          "pull_requests.merge.identity must name the merge App installation",
      },
    });
  });

  test("shadow runs with no identity, and checks one it names", () => {
    expect(parseMergePolicy(values({ mode: "shadow" }))).toMatchObject({
      ok: true,
      value: { mode: "shadow", identity: null },
    });
    expect(
      parseMergePolicy(values({ mode: "shadow", identity })),
    ).toMatchObject({
      ok: true,
      value: { mode: "shadow", identity: { appId: 17, installationId: 42 } },
    });
    expect(
      parseMergePolicy(values({ mode: "shadow", identity: { app_id: 0 } })),
    ).toMatchObject({ ok: false });
  });

  test("refuses any other mode", () => {
    expect(
      parseMergePolicy(values({ mode: "dry-run", identity })),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "invalid-merge-policy",
        reason: "pull_requests.merge.mode must be merge or shadow",
      },
    });
  });
});
