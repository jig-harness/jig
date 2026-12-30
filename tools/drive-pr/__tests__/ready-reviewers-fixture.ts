/**
 * Shared fixture for the drive-pr ready-reviewer test files: a drive that
 * converges on a Ready pull request waits for the reviewers
 * `review.draft_skipping_reviewers` names, which marking a draft Ready
 * summons, before it reports convergence.
 *
 * The forge is a fixture directory. Marking Ready does not add its timeline
 * event, so a test plays the reviewer by writing that event and the reviewer's
 * check run once the stub has seen `gh pr ready` (or, for a re-armed drive,
 * before it starts), and the drive's own polls pick them up.
 */
import { expect } from "bun:test";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CheckRunFixture,
  type Fixture,
  scratchClean,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import {
  mergeLayers,
  parseConfigText,
} from "../../../plugin/shared/config-layers.ts";
import { definedFields } from "../../../plugin/shared/defined-fields.ts";
import { PASS_NOOP, pollUntil, spawnDriveIn } from "./drive-loop-harness.ts";

export const writeFixture = (f: Fixture) => rawFixture(f, scratchClean.dir);

export const SKIPPER = "coderabbitai";
/** When the stub's Ready mark is taken to have happened. */
export const READY_AT = "2026-11-11T08:00:00Z";
export const BEFORE_READY = "2026-11-11T07:00:00Z";
export const AFTER_READY = "2026-11-11T09:00:00Z";

export const skipperRun = (
  started: string,
  over: Partial<CheckRunFixture> = {},
): CheckRunFixture => ({
  name: "CodeRabbit",
  app: SKIPPER,
  status: "completed",
  conclusion: "success",
  title: "Review completed",
  started,
  ...over,
});

export const draftSkip = skipperRun(BEFORE_READY, {
  conclusion: "skipped",
  title: "Review skipped: draft pull request",
});

export const readyEvent = [
  {
    event: "ready_for_review",
    created_at: READY_AT,
    actor: { login: "drive-user" },
  },
];

/** Replace a fixture file atomically, so a poll never reads half of it. */
export function replace(dir: string, name: string, text: string): void {
  writeFileSync(join(dir, `${name}.next`), text);
  renameSync(join(dir, `${name}.next`), join(dir, name));
}

/** Take another fixture's served file as this one's: the forge's answer changed. */
export function adopt(dir: string, other: { dir: string }, name: string): void {
  copyFileSync(join(other.dir, name), join(dir, `${name}.next`));
  renameSync(join(dir, `${name}.next`), join(dir, name));
}

export const converged = (over: Partial<Fixture> = {}): Fixture => ({
  threads: [],
  reviewedSha: scratchClean.head,
  head: scratchClean.head,
  isDraft: true,
  ...over,
});

/** The default review runs plus `extra`, as a fixture's `checkRuns`. */
export const runsWith = (...extra: CheckRunFixture[]): CheckRunFixture[] => [
  {
    name: "AI review (shadow)",
    status: "completed",
    conclusion: "neutral",
    app: "example-review",
  },
  {
    name: "AI review",
    status: "completed",
    conclusion: "skipped",
    app: "github-actions",
  },
  ...extra,
];

export interface Driven {
  exitCode: number;
  stderr: string;
  dir: string;
}

/**
 * Drive the fixture to its end. `during` runs once the stub has recorded the
 * Ready mark, playing the forge's side.
 */
export async function drive(
  f: Fixture,
  opts: {
    /** The base's `review.draft_skipping_reviewers`. */
    apps?: string[];
    wait?: string;
    args?: string[];
    pass?: string[];
    /** Resolve the base for real; the scratch clone has none. */
    realPolicy?: boolean;
    /** Extra environment for the drive, replacing suite values of the same name. */
    env?: Record<string, string>;
    /** Runs on the written fixture before the drive starts. */
    before?: (dir: string) => void;
    during?: (
      dir: string,
      waiting: () => Promise<void>,
    ) => void | Promise<void>;
  } = {},
): Promise<Driven> {
  const { dir, stateDir } = writeFixture(f);
  opts.before?.(dir);
  const env: Record<string, string> = {
    DRIVE_PR_READY_REVIEW_WAIT: opts.wait ?? "60",
  };
  if (opts.apps !== undefined) {
    const suite = process.env.JIG_OVERLAY as string;
    env.JIG_OVERLAY = join(dir, "base-policy.json");
    writeFileSync(
      env.JIG_OVERLAY,
      JSON.stringify(
        mergeLayers(parseConfigText(readFileSync(suite, "utf8"), suite), {
          review: { draft_skipping_reviewers: opts.apps },
        }),
      ),
    );
  }
  Object.assign(env, opts.env ?? {});
  const proc = spawnDriveIn(
    dir,
    stateDir,
    ["--no-head-sync", ...(opts.args ?? []), "--", ...(opts.pass ?? PASS_NOOP)],
    undefined,
    { env, ...definedFields({ realPolicy: opts.realPolicy }) },
  );
  const settled = Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (opts.during !== undefined) {
    const seen = await pollUntil(
      () => existsSync(join(dir, "ready-calls")),
      2400,
    );
    expect(seen).toBe(true);
    // The drive's own log says when it is waiting, so the reviewer reports
    // after that and not by luck of timing.
    const waiting = async () => {
      const said = await pollUntil(
        () =>
          [...new Bun.Glob("**/drive-pr-999.log").scanSync(stateDir)].some(
            (log) =>
              readFileSync(join(stateDir, log), "utf8").includes(
                "waiting for the reviewers that skip drafts",
              ),
          ),
        2400,
      );
      expect(said).toBe(true);
    };
    await opts.during(dir, waiting);
  }
  const [stderr, exitCode] = await settled;
  return { dir, stderr, exitCode };
}

export const result = (r: Driven) => ({ ...r, stdout: "" });
