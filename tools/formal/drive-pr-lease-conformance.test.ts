import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import {
  fence,
  isStale,
  type Lease as HeldLease,
  type Liveness,
} from "../../plugin/shared/liveness.ts";
import { failed, ok } from "../../plugin/shared/outcome.ts";
import { isoFromMs } from "../../plugin/shared/time.ts";
import type {
  Lease,
  Session,
  TreeLease,
} from "../../packages/harness/src/skills/drive-pr/lib/state/lease-model.ts";
import {
  isMine,
  isRecycledPid,
  sameAdmission,
} from "../../packages/harness/src/skills/drive-pr/lib/state/lease-records.ts";
import { treeIsMine } from "../../packages/harness/src/skills/drive-pr/lib/state/lease-tree.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const VECTORS_PATH = resolve(
  import.meta.dir,
  "../../formal/vectors/drive-pr-lease.json",
);

interface FenceVector {
  name: string;
  expectedGen: number;
  actualGen: number;
  outcome: "ok" | "superseded" | "regressed";
}

interface StaleVector {
  name: string;
  expiresAtSec: number | null;
  nowSec: number;
  verdict: "alive" | "dead" | "foreign" | "unreadable" | "unverifiable" | null;
  expectedStale: boolean;
}

interface OwnershipVector {
  name: string;
  lease: {
    pr: string;
    actor: string;
    holder: "session" | "worktree";
    pid: number;
    host: string;
    generation: number;
    sessionStarted: string;
  };
  session: {
    pid: number;
    host: string;
    sessionStarted: string;
  };
  callerActor: string;
  callerPr: string | null;
  admitted: {
    pid: number;
    host: string;
    generation: number;
  };
  expected: {
    isMine: boolean;
    treeIsMine: boolean;
    isRecycledPid: boolean;
    sameAdmission: boolean;
  };
}

interface DriveStep {
  event: Record<string, unknown>;
  accepted: boolean;
  treeAPresent: boolean;
  treeARev: number | null;
  pr42AGen: number | null;
  pr42BGen: number | null;
  remoteAllowedForB: boolean;
  ledgerStopped: boolean;
}

interface DriveScenario {
  name: string;
  steps: DriveStep[];
}

interface DriveLeaseVectors {
  fenceCases: FenceVector[];
  staleCases: StaleVector[];
  ownershipCases: OwnershipVector[];
  driveScenarios: DriveScenario[];
}

function loadVectors(): DriveLeaseVectors {
  const parsed: unknown = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("drive-pr-lease vectors root must be an object");
  }
  const obj = parsed as Partial<DriveLeaseVectors>;
  if (
    !Array.isArray(obj.fenceCases) ||
    !Array.isArray(obj.staleCases) ||
    !Array.isArray(obj.ownershipCases) ||
    !Array.isArray(obj.driveScenarios) ||
    obj.fenceCases.length === 0 ||
    obj.staleCases.length === 0 ||
    obj.ownershipCases.length === 0
  ) {
    throw new Error("drive-pr-lease vectors are incomplete");
  }
  return obj as DriveLeaseVectors;
}

const vectors = loadVectors();

const BASE_MS = Date.UTC(2026, 11, 5, 12, 0, 0);

function toVerdict(v: StaleVector["verdict"]): Liveness | undefined {
  if (v === null) return undefined;
  if (v === "alive") return ok({ state: "alive", reason: "running" });
  if (v === "dead") return ok({ state: "dead", reason: "exited" });
  return failed(v, `verdict ${v}`);
}

function makeLease(v: OwnershipVector["lease"]): Lease {
  return {
    holder: v.holder,
    pid: v.pid,
    host: v.host,
    hostId: "host-id-a",
    bootId: "boot-1",
    start: v.holder === "worktree" ? "" : "Sat Dec 05 12:00:00 2026",
    platform: "linux",
    actor: v.actor,
    worktree: `/tmp/${v.actor}`,
    startedAt: "2026-12-05T12:00:00.000Z",
    lastSeen: "2026-12-05T12:00:00.000Z",
    expiresAt: "2026-12-05T18:00:00.000Z",
    command: "set-verified",
    generation: v.generation,
    sessionStarted: v.sessionStarted,
  };
}

function makeTreeLease(v: OwnershipVector["lease"]): TreeLease {
  return {
    ...makeLease(v),
    pr: v.pr,
    revision: "rev-1",
  };
}

function makeSession(v: OwnershipVector["session"]): Session {
  return {
    pid: v.pid,
    host: v.host,
    source: v.pid === 0 ? "none" : "DRIVE_PR_SESSION",
    sessionStarted: v.sessionStarted,
  };
}

describe("Lean 4 conformance: shared/liveness fence & isStale", () => {
  for (const vec of vectors.fenceCases) {
    test(vec.name, () => {
      const actual = fence(vec.expectedGen, vec.actualGen);
      if (vec.outcome === "ok") {
        expect(actual.ok).toBe(true);
        if (actual.ok) expect(actual.value).toBe(vec.actualGen);
      } else {
        expect(actual.ok).toBe(false);
        if (!actual.ok) expect(actual.failure.code).toBe(vec.outcome);
      }
    });
  }

  for (const vec of vectors.staleCases) {
    test(vec.name, () => {
      const lease: HeldLease = {
        holder: {
          hostId: "host-id-a",
          host: "host-a",
          bootId: "boot-1",
          pid: 1234,
          start: "Sat Dec 05 12:00:00 2026",
        },
        generation: 1,
        startedAt: isoFromMs(BASE_MS),
        renewedAt: isoFromMs(BASE_MS),
        expiresAt:
          vec.expiresAtSec === null
            ? "not-a-timestamp"
            : isoFromMs(BASE_MS + vec.expiresAtSec * 1000),
      };
      const now = Temporal.Instant.fromEpochMilliseconds(
        BASE_MS + vec.nowSec * 1000,
      );
      expect(isStale(lease, now, toVerdict(vec.verdict))).toBe(
        vec.expectedStale,
      );
    });
  }
});

describe("Lean 4 conformance: drive-pr lease ownership & fencing", () => {
  for (const vec of vectors.ownershipCases) {
    test(vec.name, () => {
      const lease = makeLease(vec.lease);
      const treeLease = makeTreeLease(vec.lease);
      const session = makeSession(vec.session);
      const admitted: Lease = {
        ...lease,
        pid: vec.admitted.pid,
        host: vec.admitted.host,
        generation: vec.admitted.generation,
      };
      expect(isMine(lease, session, vec.callerActor)).toBe(vec.expected.isMine);
      expect(
        treeIsMine(treeLease, session, vec.callerActor, vec.callerPr),
      ).toBe(vec.expected.treeIsMine);
      expect(isRecycledPid(lease, session, vec.callerActor)).toBe(
        vec.expected.isRecycledPid,
      );
      expect(sameAdmission(lease, admitted)).toBe(vec.expected.sameAdmission);
    });
  }
});

const ROLLBACK_RUNNER = `
import { join } from "node:path";
import {
  readTreeLease,
  writeTreeLease,
} from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-records.ts"))};
import { treeLeaseRef } from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-model.ts"))};
import { rollbackTreeLease } from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-tree.ts"))};

const stateDir = process.env.STATE_DIR;
const ref = treeLeaseRef(stateDir, "wt-a");
const base = {
  holder: "session",
  pid: 1001,
  host: "host-a",
  hostId: "host-id-a",
  bootId: "boot-1",
  start: "Sat Dec 05 12:00:00 2026",
  platform: "linux",
  actor: "wt-a",
  worktree: "/tmp/wt-a",
  startedAt: "2026-12-05T12:00:00.000Z",
  lastSeen: "2026-12-05T12:00:00.000Z",
  expiresAt: "2026-12-05T18:00:00.000Z",
  command: "set-verified",
  generation: 1,
  sessionStarted: "2026-12-05T12:00:00.000Z",
  pr: "42",
  revision: "rev-1",
};
writeTreeLease(ref, base);
await rollbackTreeLease(stateDir, "wt-a", { ...base, revision: "rev-99" }, null);
const afterWrongRev = readTreeLease(ref);
await rollbackTreeLease(stateDir, "wt-a", base, null);
const afterMatchRev = readTreeLease(ref);
console.log(JSON.stringify({
  afterWrongRevPresent: afterWrongRev !== null,
  afterWrongRevRevision: afterWrongRev?.revision ?? null,
  afterMatchRevPresent: afterMatchRev !== null,
}));
`;

describe("Lean 4 conformance: SQLite rollbackTreeLease revision fence", () => {
  test("rollback restores only on matching revision and never clobbers a superseded sibling", () => {
    const scenario = vectors.driveScenarios.find(
      (s) =>
        s.name ===
        "rollback_restores_when_revision_matches_and_skips_when_superseded",
    );
    expect(scenario).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "jig-lean-lease-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    try {
      const proc = spawnSync(
        process.execPath,
        ["--no-env-file", "-e", ROLLBACK_RUNNER],
        {
          cwd: REPO_ROOT,
          env: {
            ...withoutLeakyGitEnv(process.env),
            HOME: dir,
            USERPROFILE: dir,
            XDG_STATE_HOME: join(dir, "xdg"),
            STATE_DIR: stateDir,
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
      const out: unknown = JSON.parse((proc.stdout ?? "").trim());
      expect(out).toEqual({
        afterWrongRevPresent: scenario?.steps[1]?.treeAPresent ?? false,
        afterWrongRevRevision: "rev-1",
        afterMatchRevPresent: scenario?.steps[2]?.treeAPresent ?? true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const BEFORE_RUNNER = `
import { join } from "node:path";
import {
  readTreeLease,
  writeTreeLease,
} from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-records.ts"))};
import { treeLeaseRef } from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-model.ts"))};
import { rollbackTreeLease } from ${JSON.stringify(join(REPO_ROOT, "packages/harness/src/skills/drive-pr/lib/state/lease-tree.ts"))};

const stateDir = process.env.STATE_DIR;
const ref = treeLeaseRef(stateDir, "wt-a");
const base = {
  holder: "session",
  pid: 1001,
  host: "host-a",
  hostId: "host-id-a",
  bootId: "boot-1",
  start: "Sat Dec 05 12:00:00 2026",
  platform: "linux",
  actor: "wt-a",
  worktree: "/tmp/wt-a",
  startedAt: "2026-12-05T12:00:00.000Z",
  lastSeen: "2026-12-05T12:00:00.000Z",
  expiresAt: "2026-12-05T18:00:00.000Z",
  command: "set-verified",
  generation: 1,
  sessionStarted: "2026-12-05T12:00:00.000Z",
  pr: "42",
  revision: "rev-1",
};
const prev = { ...base, revision: "rev-0", generation: 1 };
const claim = { ...base, revision: "rev-1", generation: 2 };
writeTreeLease(ref, claim);
await rollbackTreeLease(stateDir, "wt-a", claim, prev);
const restored = readTreeLease(ref);
const sibling = { ...base, revision: "rev-2", generation: 2 };
writeTreeLease(ref, sibling);
await rollbackTreeLease(stateDir, "wt-a", claim, prev);
const preserved = readTreeLease(ref);
console.log(JSON.stringify({ restored, preserved }));
`;

describe("rollbackTreeLease with a captured previous row", () => {
  test("restores the full previous row, and keeps a same-generation sibling", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-lean-lease-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    try {
      const proc = spawnSync(
        process.execPath,
        ["--no-env-file", "-e", BEFORE_RUNNER],
        {
          cwd: REPO_ROOT,
          env: {
            ...withoutLeakyGitEnv(process.env),
            HOME: dir,
            USERPROFILE: dir,
            XDG_STATE_HOME: join(dir, "xdg"),
            STATE_DIR: stateDir,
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
      const out = JSON.parse((proc.stdout ?? "").trim()) as {
        restored: { revision: string; generation: number } | null;
        preserved: { revision: string; generation: number } | null;
      };
      expect(out.restored?.revision).toBe("rev-0");
      expect(out.restored?.generation).toBe(1);
      expect(out.preserved?.revision).toBe("rev-2");
      expect(out.preserved?.generation).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
