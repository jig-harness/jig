import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  evaluateMergePolicy,
  type MergeMethod,
  type MergePolicy,
  type MergePolicyInput,
  type MergeRefusal,
  parseMergePolicy,
} from "../../plugin/dispatch/lib/merge-policy.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import type { HeadCheck } from "../../plugin/skills/drive-pr/scripts/lib/merge-ready.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const VECTORS_PATH = resolve(
  import.meta.dir,
  "../../formal/vectors/delegated-merge.json",
);

interface PolicyVector {
  name: string;
  input: {
    killed: boolean;
    defaultBranch: string;
    listedHead: string;
    holdLabels: string[];
    certificate: { head: string; headValid: boolean; atValid: boolean } | null;
    tracker: "unreadable" | null | { labels: string[]; size: string | null };
    files: string[] | null;
    filesValid: boolean;
    changedLines: number | null;
    commits: string[] | null;
    facts: {
      head: string;
      base: string | null;
      draft: boolean;
      mergeable: string;
      mergeState: string;
      mergeQueue: boolean;
      reviewDecision: string | null;
      author: string | null;
      authorAssociation: string;
      crossRepository: boolean | null;
      labels: string[];
      labelsPartial: boolean;
      unresolvedThreads: number;
      checks: Array<{
        name: string;
        app: string | null;
        required: boolean;
        state: HeadCheck["state"];
        id: number | null;
        startedAt: number | null;
        completedAt: number | null;
      }>;
      methods: { squash: boolean; merge: boolean; rebase: boolean };
      partial: string | null;
    };
  };
  expected:
    | { ok: true; className: string; head: string; method: MergeMethod }
    | { ok: false; code: MergeRefusal };
}

interface JournalStep {
  event:
    | { op: "arm"; slug: string; pr: number; head: string }
    | { op: "refuseUnsent" }
    | { op: "sendAndVerifyOk" }
    | { op: "sendAndMismatch"; pauseWriteOk: boolean }
    | { op: "crashWhilePending"; sent: boolean }
    | { op: "recoverTick"; repo: string; pauseWriteOk: boolean }
    | { op: "operatorRemovePause" }
    | { op: "pauseReadError"; unreadable: boolean };
  accepted: boolean;
  pending: boolean;
  pendingStopped: boolean;
  pauseFile: boolean;
  t1PreviouslyAttempted: boolean;
  t2PreviouslyAttempted: boolean;
}

interface JournalStepResult {
  op: JournalStep["event"]["op"];
  accepted: boolean;
  pending: boolean;
  pendingStopped: boolean;
  pauseFile: boolean;
  t1PreviouslyAttempted: boolean;
  t2PreviouslyAttempted: boolean;
}

interface JournalScenario {
  name: string;
  steps: JournalStep[];
}

interface VectorsFile {
  policyCases: PolicyVector[];
  journalScenarios: JournalScenario[];
}

/** The vectors, checked at their boundary: a file that parsed but carried no
    cases would let both replay loops register no test at all. */
function readVectors(raw: string): VectorsFile {
  const parsed: unknown = JSON.parse(raw);
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(parsed)) throw new Error("the vectors are not an object");
  const { policyCases, journalScenarios } = parsed;
  if (!Array.isArray(policyCases) || policyCases.length === 0)
    throw new Error("the vectors carry no policy cases");
  if (!Array.isArray(journalScenarios) || journalScenarios.length === 0)
    throw new Error("the vectors carry no journal scenarios");
  for (const [index, vec] of policyCases.entries()) {
    if (!isRecord(vec) || typeof vec.name !== "string" || vec.name === "")
      throw new Error(`policy case ${index} has no name`);
    if (!isRecord(vec.expected) || typeof vec.expected.ok !== "boolean")
      throw new Error(`policy case ${vec.name} has no expected outcome`);
  }
  for (const [index, scenario] of journalScenarios.entries()) {
    if (
      !isRecord(scenario) ||
      typeof scenario.name !== "string" ||
      scenario.name === ""
    )
      throw new Error(`journal scenario ${index} has no name`);
    if (!Array.isArray(scenario.steps) || scenario.steps.length === 0)
      throw new Error(`journal scenario ${scenario.name} has no steps`);
  }
  const names = [
    ...policyCases.map((vec: PolicyVector) => vec.name),
    ...journalScenarios.map((scenario: JournalScenario) => scenario.name),
  ];
  if (new Set(names).size !== names.length)
    throw new Error("the vectors repeat a case name");
  return { policyCases, journalScenarios };
}

const vectors = readVectors(readFileSync(VECTORS_PATH, "utf8"));

const parsedPolicy = parseMergePolicy({
  pull_requests: {
    merge: {
      identity: { app_id: 17, installation_id: 42 },
      protected_paths: ["security-policy/**"],
      classes: [
        {
          name: "small-unflagged",
          commits: ["fix", "chore(dispatch)"],
          authors: ["own"],
          max_size: "small",
          max_changed_lines: 200,
          refuse_labels: ["hitl", "security"],
          refuse_paths: ["migrations/**", "infra/**"],
          required_checks: ["gates"],
          reviewer_check: "AI review",
          method: "squash",
        },
      ],
    },
  },
  review: { reviewer_app: "example-review" },
  ci: { hold_label: "ci:hold" },
});
if (!parsedPolicy.ok || parsedPolicy.value === null) {
  throw new Error("failed to parse conformance policy fixture");
}
const POLICY: MergePolicy = parsedPolicy.value;

function isoAt(sec: number | null): string | null {
  if (sec === null) return null;
  return new Date(Date.UTC(2026, 11, 5, 12, 0, sec)).toISOString();
}

function toTsInput(v: PolicyVector["input"]): MergePolicyInput {
  return {
    killed: v.killed,
    defaultBranch: v.defaultBranch,
    listedHead: v.listedHead,
    holdLabels: v.holdLabels,
    certificate:
      v.certificate === null
        ? null
        : {
            head: v.certificate.head,
            at: v.certificate.atValid
              ? "2026-12-05T12:32:00.000Z"
              : "not-a-date",
          },
    tracker: v.tracker,
    files:
      v.files === null
        ? null
        : v.files.map((path) => ({
            path: v.filesValid ? path : "../escape.ts",
            status: "modified",
          })),
    changedLines: v.changedLines,
    commits: v.commits,
    facts: {
      head: v.facts.head,
      ...(v.facts.base === null ? {} : { base: v.facts.base }),
      draft: v.facts.draft,
      mergeable: v.facts.mergeable,
      mergeState: v.facts.mergeState,
      mergeQueue: v.facts.mergeQueue,
      reviewDecision: v.facts.reviewDecision,
      ...(v.facts.author === null ? {} : { author: v.facts.author }),
      authorAssociation: v.facts.authorAssociation,
      crossRepository: v.facts.crossRepository,
      labels: v.facts.labels,
      labelsPartial: v.facts.labelsPartial,
      unresolvedThreads: v.facts.unresolvedThreads,
      checks: v.facts.checks.map((c) => ({
        name: c.name,
        app: c.app,
        required: c.required,
        state: c.state,
        ...(c.id === null ? {} : { id: c.id }),
        startedAt: isoAt(c.startedAt),
        completedAt: isoAt(c.completedAt),
      })),
      methods: v.facts.methods,
      partial: v.facts.partial,
    },
  };
}

describe("Lean 4 conformance: evaluateMergePolicy", () => {
  for (const vec of vectors.policyCases) {
    test(vec.name, () => {
      const actual = evaluateMergePolicy(POLICY, toTsInput(vec.input));
      if (vec.expected.ok) {
        expect(actual.ok).toBe(true);
        if (actual.ok) {
          expect(actual.value.className).toBe(vec.expected.className);
          expect(actual.value.head).toBe(vec.expected.head);
          expect(actual.value.method).toBe(vec.expected.method);
        }
      } else {
        expect(actual.ok).toBe(false);
        if (!actual.ok) {
          expect(actual.failure.code).toBe(vec.expected.code);
        }
      }
    });
  }
});

const JOURNAL_RUNNER = `
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  armMergeVerification,
  pendingMergeVerification,
  previouslyAttempted,
  recordMergeMismatch,
  recordMergeRefusal,
  recordMergeSuccess,
} from ${JSON.stringify(join(REPO_ROOT, "plugin/dispatch/lib/merge-journal.ts"))};
import {
  hostStop,
  mergeVerificationNeed,
  recoverMergeVerification,
} from ${JSON.stringify(join(REPO_ROOT, "plugin/dispatch/lib/merge-pause.ts"))};
import { tickComments } from ${JSON.stringify(join(REPO_ROOT, "plugin/dispatch/lib/tick-comments.ts"))};

const steps = JSON.parse(process.env.STEPS_JSON ?? "[]");
const jigHome = process.env.JIG_HOME;
// A failed pause write is injected by pointing JIG_HOME under a regular file:
// creating the directory then fails for every user, where a mode cannot stop
// a privileged container.
const blockedHome = process.env.BLOCKED_JIG_HOME;
const pausePath = () => join(process.env.JIG_HOME, "merge.pause");
const HEAD = "a".repeat(40);
const BASE = { name: "main", head: "c".repeat(40) };

let currentAttempt = null;
let currentSlug = null;
let liveUnsent = false;

const auditIo = () => ({
  comments: tickComments({
    list: async () => ({
      ok: true,
      value: [{ user: { login: "dispatcher" }, body: "<!-- jig-delegated-merge:" + HEAD + " -->" }],
    }),
  }),
  login: "dispatcher",
  bound: { deadline: Date.now() + 30_000, signal: AbortSignal.timeout(30_000) },
  unread: () => {},
});

const results = [];
for (const step of steps) {
  const ev = step.event;
  let accepted = false;
  if (ev.op === "arm") {
    if (hostStop() === null) {
      const admitted = {
        className: "small-unflagged",
        head: ev.head,
        method: "squash",
        checks: ["gates"],
        certificate: { head: ev.head, at: "2026-12-05T12:32:00.000Z" },
      };
      const armed = armMergeVerification(ev.slug, ev.pr, "review-merger[bot]", admitted, BASE, null);
      if (armed !== null) {
        currentAttempt = armed;
        currentSlug = ev.slug;
        liveUnsent = true;
        accepted = true;
      }
    }
  } else if (ev.op === "refuseUnsent") {
    if (liveUnsent && currentAttempt !== null) {
      recordMergeRefusal(currentSlug, currentAttempt, "unsent refusal");
      currentAttempt = null;
      liveUnsent = false;
      accepted = true;
    }
  } else if (ev.op === "sendAndVerifyOk") {
    if (liveUnsent && currentAttempt !== null) {
      await recordMergeSuccess(currentSlug, currentAttempt, auditIo());
      currentAttempt = null;
      liveUnsent = false;
      accepted = true;
    }
  } else if (ev.op === "sendAndMismatch") {
    if (liveUnsent && currentAttempt !== null) {
      if (!ev.pauseWriteOk) process.env.JIG_HOME = blockedHome;
      try {
        const { stopped } = mergeVerificationNeed(
          currentSlug,
          currentAttempt.pr,
          "https://github.com/" + currentSlug + "/pull/" + currentAttempt.pr,
          currentAttempt.head,
          "mismatch",
        );
        recordMergeMismatch(currentSlug, currentAttempt, "mismatch", stopped);
      } finally {
        process.env.JIG_HOME = jigHome;
      }
      liveUnsent = false;
      accepted = true;
    }
  } else if (ev.op === "crashWhilePending") {
    if (liveUnsent && pendingMergeVerification() !== null) {
      liveUnsent = false;
      currentAttempt = null;
      accepted = true;
    }
  } else if (ev.op === "recoverTick") {
    if (!liveUnsent && pendingMergeVerification() !== null) {
      if (!ev.pauseWriteOk) process.env.JIG_HOME = blockedHome;
      try {
        recoverMergeVerification(ev.repo);
      } finally {
        process.env.JIG_HOME = jigHome;
      }
      accepted = true;
    }
  } else if (ev.op === "pauseReadError") {
    // A directory where the stop file belongs reads back as unreadable: the
    // host stop then reports that it could not be read, which stops merges too.
    mkdirSync(pausePath(), { recursive: true });
    accepted = hostStop() !== null && hostStop()?.read === false;
  } else if (ev.op === "operatorRemovePause") {
    if (existsSync(pausePath())) rmSync(pausePath(), { recursive: true, force: true });
    accepted = true;
  } else {
    // A step the harness does not implement must fail loudly: falling through
    // would record accepted as false and compare it as if the event had refused.
    throw new Error("unsupported journal step: " + ev.op);
  }

  const pend = pendingMergeVerification();
  results.push({
    op: ev.op,
    accepted,
    pending: pend !== null,
    pendingStopped: pend?.stopped ?? false,
    pauseFile: existsSync(pausePath()),
    t1PreviouslyAttempted: previouslyAttempted("owner/repo", 101, HEAD),
    t2PreviouslyAttempted: previouslyAttempted("owner/repo", 102, HEAD),
  });
}
console.log(JSON.stringify(results));
`;

describe("Lean 4 conformance: merge-journal & merge-pause", () => {
  for (const scenario of vectors.journalScenarios) {
    test(scenario.name, () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-lean-journal-"));
      const jigHome = join(dir, "jig-home");
      const xdgState = join(dir, "xdg-state");
      // A regular file at this path makes creating `blocked-home` fail with
      // ENOTDIR, whatever user (or container) runs the suite.
      const blocker = join(dir, "blocker");
      const blockedHome = join(blocker, "jig-home");
      mkdirSync(jigHome, { recursive: true });
      mkdirSync(xdgState, { recursive: true });
      writeFileSync(blocker, "");
      try {
        const proc = spawnSync(
          process.execPath,
          ["--no-env-file", "-e", JOURNAL_RUNNER],
          {
            cwd: REPO_ROOT,
            env: {
              ...withoutLeakyGitEnv(process.env),
              HOME: dir,
              // Windows' home-directory contract reads USERPROFILE, so the
              // child's state must be redirected there as well.
              USERPROFILE: dir,
              JIG_HOME: jigHome,
              BLOCKED_JIG_HOME: blockedHome,
              XDG_STATE_HOME: xdgState,
              STEPS_JSON: JSON.stringify(scenario.steps),
            },
            encoding: "utf8",
          },
        );
        expectSpawnExit(
          {
            exitCode: proc.status ?? 1,
            stdout: proc.stdout ?? "",
            stderr: proc.stderr ?? "",
          },
          0,
        );
        const actualSteps = JSON.parse(
          (proc.stdout ?? "").trim(),
        ) as JournalStepResult[];
        expect(actualSteps.length).toBe(scenario.steps.length);
        for (let i = 0; i < scenario.steps.length; i++) {
          const exp = scenario.steps[i];
          const act = actualSteps[i];
          expect(exp).toBeDefined();
          expect(act).toBeDefined();
          if (exp === undefined || act === undefined) continue;
          expect({ step: i, ...act }).toEqual({
            step: i,
            op: exp.event.op,
            accepted: exp.accepted,
            pending: exp.pending,
            pendingStopped: exp.pendingStopped,
            pauseFile: exp.pauseFile,
            t1PreviouslyAttempted: exp.t1PreviouslyAttempted,
            t2PreviouslyAttempted: exp.t2PreviouslyAttempted,
          });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
