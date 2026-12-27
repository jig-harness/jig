import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  CheckRun as EvidenceCheckRun,
  CommitStatus as EvidenceCommitStatus,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/evidence.ts";
import {
  failingNames,
  failingStatusNames,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/evidence.ts";
import {
  type CheckRunFixture,
  REVIEWER_RUN,
  DORMANT_ARM,
  scratchClean,
  probeIn,
  useDrivePrSuite,
} from "./drive-pr-harness.ts";
import {
  PASS_LOUD,
  PASS_TASK,
  state,
  skipLongDriveFixture,
} from "./drive-loop-harness.ts";
import { runDriveIn } from "./scratch-policy.ts";
import { writeFixture, NO_REPAIR } from "./final-ci-fixture.ts";

useDrivePrSuite();
setDefaultTimeout(120_000);

describe("drive.ts loop control", () => {
  it("stops for /fix-ci when the unlabel-triggered full-CI witness completed red", async () => {
    const failing: CheckRunFixture = {
      name: "code-quality-and-build",
      status: "completed",
      conclusion: "failure",
      app: "github-actions",
      started: "2026-09-10T10:01:00Z",
    };
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      ciHeld: true,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, failing],
    });
    writeFileSync(
      join(dir, "timeline.json"),
      JSON.stringify([
        {
          node_id: "LE_1",
          event: "labeled",
          label: { name: "ci:hold" },
          actor: { login: "drive-user" },
          created_at: "2026-09-10T09:59:00Z",
        },
      ]),
    );
    const seeded = await state(
      stateDir,
      [
        "set-ci-hold",
        "999",
        "--set",
        "held",
        "--event-id",
        "LE_1",
        "--head",
        scratchClean.head,
        "--actor-name",
        "drive-user",
        "--created-at",
        "2026-09-10T09:59:00Z",
        "--check-run-watermark",
        "10000",
      ],
      scratchClean.dir,
    );
    expect(seeded.exitCode).toBe(0);
    rmSync(join(scratchClean.dir, ".context"), {
      recursive: true,
      force: true,
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      { env: NO_REPAIR },
    );
    expect(r.stderr).toContain("stopping for /fix-ci");
    expect(r.exitCode).toBe(1);
    expect(r.stderr).not.toContain("RAN_THE_PASS");
  });

  it("does not retry forever when a post-unlabel cascade leaves required jobs skipped and something else red", async () => {
    // The shape: `detect-changes` fails after the unlabel, cascading the
    // required `code-quality-and-build`/`tests` into `skipped`.
    // `completedRequiredCi` correctly refuses a skipped run as a witness, so
    // `final-ready` returns 4. Taking that 4 as "still pending" sleeps
    // forever; the driver must instead decide on a fresh aggregate, not on a
    // pre-unlabel `status.ci` snapshot.
    //
    // `skipped` is deliberately PASSING to the aggregate verdict, so the red
    // here has to come from the job that actually failed — which is precisely
    // why the decision rests on the fresh aggregate rather than on exit 4.
    const cascade: CheckRunFixture[] = [
      {
        name: "detect-changes",
        status: "completed",
        conclusion: "failure",
        app: "github-actions",
        started: "2026-09-10T10:01:00Z",
      },
      {
        name: "code-quality-and-build",
        status: "completed",
        conclusion: "skipped",
        app: "github-actions",
        started: "2026-09-10T10:01:00Z",
      },
      {
        name: "tests",
        status: "completed",
        conclusion: "skipped",
        app: "github-actions",
        started: "2026-09-10T10:01:00Z",
      },
    ];
    const { dir, stateDir } = writeFixture({
      threads: [],
      head: scratchClean.head,
      reviewedSha: scratchClean.head,
      ciHeld: true,
      checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...cascade],
    });
    writeFileSync(
      join(dir, "timeline.json"),
      JSON.stringify([
        {
          node_id: "LE_1",
          event: "labeled",
          label: { name: "ci:hold" },
          actor: { login: "drive-user" },
          created_at: "2026-09-10T09:59:00Z",
        },
      ]),
    );
    const seeded = await state(
      stateDir,
      [
        "set-ci-hold",
        "999",
        "--set",
        "held",
        "--event-id",
        "LE_1",
        "--head",
        scratchClean.head,
        "--actor-name",
        "drive-user",
        "--created-at",
        "2026-09-10T09:59:00Z",
        "--check-run-watermark",
        "10000",
      ],
      scratchClean.dir,
    );
    expect(seeded.exitCode).toBe(0);
    rmSync(join(scratchClean.dir, ".context"), {
      recursive: true,
      force: true,
    });
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--keep-draft", "--no-head-sync", "--", ...PASS_LOUD],
      undefined,
      // Repair disabled so this pins the DECISION (stop vs retry forever)
      // rather than the repair layered on top of it.
      { env: NO_REPAIR },
    );
    // The point of the test: it TERMINATES, with the red named. Against the
    // unfixed code this run never returns at all.
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain("stopping for /fix-ci");
    expect(r.stderr).toContain("detect-changes");
  });
  it("failingNames returns the individual failing check-run and commit-status names, unparsed", () => {
    // The structured counterpart to `ciVerdictOf`'s rendered string. Added
    // because a caller testing exact membership (`REQUIRED_FULL_CI_CHECKS`)
    // against that string's `; `/`, `-joined output cannot round-trip a
    // check name that itself contains either delimiter: a non-required
    // check literally named "Schema gate, shard 1" would split into
    // ['Schema gate', 'shard 1'] and falsely satisfy an exact-match test
    // against the required 'Schema gate'. This function sidesteps the whole
    // class by never joining and re-splitting in the first place.
    const run = (
      name: string,
      conclusion: string | null,
    ): EvidenceCheckRun => ({
      name,
      status: conclusion === null ? "in_progress" : "completed",
      conclusion,
      app: "github-actions",
      title: "",
      id: 1,
      started: "2026-09-10T10:00:00Z",
    });
    const status = (context: string, state: string): EvidenceCommitStatus => ({
      context,
      state,
      description: null,
    });

    expect(failingNames([run("Schema gate", "failure")], [], false)).toEqual([
      "Schema gate",
    ]);
    // The exact adversarial shape: a check whose
    // OWN name contains the delimiter `ciVerdictOf` joins on. Returned
    // intact, never split.
    expect(
      failingNames([run("Schema gate, shard 1", "failure")], [], false),
    ).toEqual(["Schema gate, shard 1"]);
    // Both groups — check-runs and legacy commit statuses — contribute,
    // each name exact and unsplit.
    expect(
      failingNames(
        [run("code-quality-and-build", "failure")],
        [status("ctx1", "failure")],
        false,
      ),
    ).toEqual(["code-quality-and-build", "ctx1"]);
    // Passing conclusions never appear.
    expect(failingNames([run("tests", "success")], [], false)).toEqual([]);
    // Unreadable evidence is `null`, never a guessed empty array — the same
    // "absence of evidence is not evidence of a clean set" rule `ciVerdictOf`
    // itself follows for its `unknown:` cases.
    expect(failingNames([], null, false)).toBeNull();
    expect(failingNames([], [], true)).toBeNull();
  });

  it("failingStatusNames returns the commit-status-only complement of failingCheckRunNames", () => {
    const status = (context: string, state: string): EvidenceCommitStatus => ({
      context,
      state,
      description: null,
    });
    expect(failingStatusNames([status("Schema gate", "failure")])).toEqual([
      "Schema gate",
    ]);
    // A name shared with a failing check-run still appears here — this
    // function knows nothing about check-runs at all, which is the whole
    // point: it is the independent, check-run-blind witness `drive.ts` needs
    // to tell a purely check-run-sourced required failure from one that ALSO
    // has a fresh, unambiguous status occurrence under the same name.
    expect(
      failingStatusNames([
        status("Schema gate", "failure"),
        status("other-context", "error"),
      ]),
    ).toEqual(["Schema gate", "other-context"]);
    // Passing/pending states never appear.
    expect(
      failingStatusNames([
        status("ok", "success"),
        status("still-running", "pending"),
      ]),
    ).toEqual([]);
    // Unreadable evidence is `null`, never a guessed empty array.
    expect(failingStatusNames(null)).toBeNull();
  });

  it.skipIf(skipLongDriveFixture)(
    "treats a mixed verdict as actionable when only one failing name is a stale required check",
    async () => {
      // The general form of the cascade above, but with the required
      // check ALSO failing rather than skipped — the exact shape
      // `failing: Schema gate, detect-changes` with
      // `finalCi.code === 4`. The old `.some()` predicate read ANY required
      // name in the verdict as proof the WHOLE verdict was unreliable,
      // deferring `detect-changes` — a definitively fresh, non-required
      // failure — to the witness wait right alongside the ambiguous `Schema
      // gate` one, contradicting the neighbouring comment's own stated intent
      // that a non-required failure "is trusted immediately". Fixed, the
      // verdict is stale only when EVERY failing name is required, so this
      // mixed case is dispatched as an ordinary CI-repair instead.
      const mixed: CheckRunFixture[] = [
        {
          name: "Schema gate",
          status: "completed",
          conclusion: "failure",
          app: "github-actions",
          started: "2026-09-10T10:01:00Z",
        },
        {
          name: "detect-changes",
          status: "completed",
          conclusion: "failure",
          app: "github-actions",
          started: "2026-09-10T10:01:00Z",
        },
      ];
      const { dir, stateDir } = writeFixture({
        threads: [],
        head: scratchClean.head,
        reviewedSha: scratchClean.head,
        ciHeld: true,
        checkRuns: [REVIEWER_RUN, DORMANT_ARM, ...mixed],
      });
      writeFileSync(
        join(dir, "timeline.json"),
        JSON.stringify([
          {
            node_id: "LE_1",
            event: "labeled",
            label: { name: "ci:hold" },
            actor: { login: "drive-user" },
            created_at: "2026-09-10T09:59:00Z",
          },
        ]),
      );
      const seeded = await state(
        stateDir,
        [
          "set-ci-hold",
          "999",
          "--set",
          "held",
          "--event-id",
          "LE_1",
          "--head",
          scratchClean.head,
          "--actor-name",
          "drive-user",
          "--created-at",
          "2026-09-10T09:59:00Z",
          "--check-run-watermark",
          "10000",
        ],
        scratchClean.dir,
      );
      expect(seeded.exitCode).toBe(0);
      rmSync(join(scratchClean.dir, ".context"), {
        recursive: true,
        force: true,
      });
      const r = await runDriveIn(
        dir,
        stateDir,
        [
          "--keep-draft",
          "--no-head-sync",
          "--max-rounds",
          "1",
          "--",
          ...PASS_TASK,
        ],
        undefined,
        {
          env: {
            DRIVE_PR_CI_REPAIR_ROUNDS: "1",
            // Bounds a hypothetical regression to a fast failure instead of a
            // 30-minute hang: against the OLD `.some()` predicate this fixture
            // falls into the witness wait instead of dispatching a repair.
            DRIVE_PR_FINAL_CI_WITNESS_POLLS: "1",
          },
        },
      );
      expect(r.stderr).toContain("TASK=ci-repair");
      expect(r.stderr).toContain("DETAIL=Schema gate, detect-changes");
      expect(r.stderr).not.toContain(
        "no fresh exact-head required-check witness",
      );
    },
  );

  it("drive-status.ts's --json output actually carries failingCheckNames/failingCheckRunNames/failingStatusNames", async () => {
    // `evaluate()` computed both fields on its internal report object, but
    // the CLI's own `emit()` never included either in the
    // hand-built JSON payload — so every consumer reading
    // `finalStatus.failingCheckNames`/`failingCheckRunNames` (drive.ts) saw
    // `undefined` in production, no matter how carefully the predicate that
    // reads them was tuned. Pinned directly against the real subprocess
    // output rather than only through drive.ts's own end-to-end behavior, so
    // a future refactor of emit()'s payload cannot silently drop the field
    // again without this failing. `failingStatusNames` gets the
    // identical pin for the same reason — the provenance fix in drive.ts is
    // only real if this field actually reaches the CLI boundary.
    const { dir, stateDir } = writeFixture({
      threads: [],
      checkRuns: [
        REVIEWER_RUN,
        DORMANT_ARM,
        {
          name: "Schema gate",
          status: "completed",
          conclusion: "failure",
          app: "github-actions",
          started: "2026-09-10T10:01:00Z",
        },
      ],
      statuses: [{ context: "legacy-ctx", state: "failure", description: "" }],
    });
    const r = await probeIn(dir, stateDir);
    expect(r.json.failingCheckNames).toEqual(["Schema gate", "legacy-ctx"]);
    expect(r.json.failingCheckRunNames).toEqual(["Schema gate"]);
    expect(r.json.failingStatusNames).toEqual(["legacy-ctx"]);
  });
});
