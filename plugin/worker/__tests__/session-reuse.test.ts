/**
 * `jig worker run --session-key`: key validation, Claude argv, the session
 * lifecycle with fake harnesses, and the reaper's expiry of session records.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { claudeCode } from "../../shared/agent-harness/claude-code.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { reapExpiredRuns } from "../reaper.ts";
import {
  planSession,
  type SessionRecord,
  sessionRecordPath,
  validateSessionRequest,
} from "../session-reuse.ts";
import { buildHarnessCommand } from "../tools.ts";
import type { WorkerManifest, WorkerTelemetryRecord } from "../types.ts";
import {
  cleanupTempDirs,
  createFixture,
  must,
  runJig,
  writeBrief,
} from "./run-fixtures.ts";

const scratchDirs: string[] = [];

afterEach(() => {
  cleanupTempDirs();
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-session-"));
  scratchDirs.push(dir);
  return dir;
}

const PARENT = "parent-sess-42";
const UUID = "0b8f9a52-1c3d-4e5f-8a6b-7c8d9e0f1a2b";

describe("validateSessionRequest", () => {
  test("accepts a plain key with one brief", () => {
    expect(validateSessionRequest("review-1.a_b", 1).ok).toBe(true);
    expect(validateSessionRequest("a".repeat(64), 1).ok).toBe(true);
  });

  test("rejects keys outside the pattern", () => {
    for (const key of ["", "-x", ".x", "a b", "a/b", "a".repeat(65), "é"]) {
      const checked = validateSessionRequest(key, 1);
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.failure.code).toBe("usage");
    }
  });

  test("rejects more than one brief", () => {
    const checked = validateSessionRequest("k", 2);
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.failure.reason).toContain("one --brief");
  });
});

describe("Claude argv for a session", () => {
  const input = {
    vendor: claudeCode.name,
    mode: "ro",
    tools: null,
    model: null,
    effort: null,
    title: "t",
    prompt: "p",
  } as const;

  test("stays stateless without a session", () => {
    const argv = buildHarnessCommand(input).argv;
    expect(argv).toContain("--no-session-persistence");
    expect(argv).not.toContain("--session-id");
    expect(argv).not.toContain("--resume");
  });

  test("a fresh session names its id and keeps the transcript", () => {
    const argv = buildHarnessCommand({
      ...input,
      session: { id: UUID, resume: false },
    }).argv;
    expect(argv).not.toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--session-id") + 1]).toBe(UUID);
    expect(argv).not.toContain("--resume");
  });

  test("a resumed session passes --resume", () => {
    const argv = buildHarnessCommand({
      ...input,
      session: { id: UUID, resume: true },
    }).argv;
    expect(argv).not.toContain("--no-session-persistence");
    expect(argv[argv.indexOf("--resume") + 1]).toBe(UUID);
    expect(argv).not.toContain("--session-id");
  });
});

describe("planSession", () => {
  const account = (configDir: string) => ({
    name: "sub-claude",
    vendor: claudeCode.name,
    configDir,
  });
  const common = (stateDir: string, configDir: string) => ({
    stateDir,
    parentSession: PARENT,
    key: "k1",
    account: account(configDir),
    mode: "ro" as const,
    role: "scout",
    targetDir: "/repo",
    model: null,
    ttlMs: 60_000,
  });

  test("scopes records by parent session and key", () => {
    const a = sessionRecordPath("/s", "p1", "k");
    expect(sessionRecordPath("/s", "p1", "k")).toBe(a);
    expect(sessionRecordPath("/s", "p2", "k")).not.toBe(a);
    expect(sessionRecordPath("/s", null, "k")).not.toBe(a);
    expect(sessionRecordPath("/s", "p1", "k2")).not.toBe(a);
  });

  test("a second plan for the same key while the first runs is busy", () => {
    const root = scratch();
    const first = planSession(common(root, join(root, "cfg")));
    expect(first.argv?.resume).toBe(false);
    expect(first.note).toBe("no prior session");
    const second = planSession(common(root, join(root, "cfg")));
    expect(second.argv).toBeNull();
    expect(second.note).toBe("session busy");
  });

  test("a lock older than the ttl is replaced", () => {
    const root = scratch();
    const params = common(root, join(root, "cfg"));
    const first = planSession(params);
    const later = planSession({
      ...params,
      nowMs: currentMs() + 3_600_000,
    });
    expect(first.lockPath).not.toBeNull();
    expect(later.argv?.resume).toBe(false);
    expect(later.note).toBe("no prior session");
  });

  test("an unsupported harness or mode runs stateless with the reason", () => {
    const root = scratch();
    const codex = planSession({
      ...common(root, root),
      account: { name: "c", vendor: "codex", configDir: root },
    });
    expect(codex.argv).toBeNull();
    expect(codex.note).toBe("session reuse unsupported for harness codex");
    expect(codex.lockPath).toBeNull();
    const patch = planSession({ ...common(root, root), mode: "patch" });
    expect(patch.note).toBe("session reuse unsupported in --mode patch");
  });
});

function withSessionRoles(fx: ReturnType<typeof createFixture>): string {
  const configDir = join(fx.home, "profiles", "claude-sub");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const other = join(fx.home, "profiles", "claude-sub-2");
  mkdirSync(other, { recursive: true, mode: 0o700 });
  const file = join(fx.jigHome, "dispatch.yaml");
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace(
        "workers:\n",
        `  - name: sub-claude
    vendor: claude
    config_dir: ${configDir}
    identity: claude-one@example.com
    max_per_account: 2
  - name: sub-claude-2
    vendor: claude
    config_dir: ${other}
    identity: claude-two@example.com
    max_per_account: 2
workers:\n`,
      )
      .replace(
        "    scout:\n      account: router-claude\n      effort: low\n",
        `    scout:
      account: sub-claude
    review:
      account: sub-claude-2
`,
      ),
  );
  return configDir;
}

function runSession(
  fx: ReturnType<typeof createFixture>,
  brief: string,
  extra: string[] = [],
  role = "scout",
  env: Record<string, string> = {},
): { manifest: WorkerManifest; argv: string[] } {
  const before = new Set(readdirSync(fx.logDir));
  const res = runJig(
    fx,
    [
      "worker",
      "run",
      "--role",
      role,
      "--session-key",
      "review-1",
      "--brief",
      brief,
      ...extra,
    ],
    env,
  );
  expectSpawnExit(res, 0, "session run");
  const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
  const argvFile = readdirSync(fx.logDir).find(
    (f) => f.endsWith(".argv") && !before.has(f),
  );
  const argv =
    argvFile === undefined
      ? []
      : readFileSync(join(fx.logDir, argvFile), "utf8")
          .trim()
          .split("\n")
          .map((line) => line.slice(1, -1));
  return { manifest, argv };
}

function recordFiles(fx: ReturnType<typeof createFixture>): string[] {
  const dir = join(fx.stateDir, "sessions");
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => name.endsWith(".json"))
    : [];
}

function readRecord(fx: ReturnType<typeof createFixture>): SessionRecord {
  const name = must(recordFiles(fx)[0], "session record");
  return JSON.parse(
    readFileSync(join(fx.stateDir, "sessions", name), "utf8"),
  ) as SessionRecord;
}

function writeTranscript(configDir: string, id: string): string {
  const dir = join(configDir, "projects", "x");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, "{}\n");
  return file;
}

describe("jig worker run --session-key", () => {
  test("first run records a session and the second resumes it", () => {
    const fx = createFixture();
    const configDir = withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");

    const first = runSession(fx, brief);
    const firstBrief = must(first.manifest.briefs[0], "brief");
    expect(firstBrief.session).toEqual({
      key: "review-1",
      reused: false,
      recorded: true,
      note: "no prior session",
    });
    expect(first.argv).toContain("--session-id");
    expect(first.argv).not.toContain("--no-session-persistence");
    const record = readRecord(fx);
    expect(record.session_id).toBe(
      first.argv[first.argv.indexOf("--session-id") + 1] as string,
    );
    expect(record.parent_session).toBe(PARENT);
    expect(record.account).toBe("sub-claude");
    expect(record.config_dir).toBe(configDir);

    writeTranscript(configDir, record.session_id);
    const second = runSession(fx, brief);
    expect(must(second.manifest.briefs[0], "brief").session).toEqual({
      key: "review-1",
      reused: true,
      recorded: true,
      note: null,
    });
    expect(second.argv[second.argv.indexOf("--resume") + 1]).toBe(
      record.session_id,
    );
    expect(readRecord(fx).session_id).toBe(record.session_id);

    const rows = readFileSync(join(fx.stateDir, "telemetry.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as WorkerTelemetryRecord);
    expect(rows.map((r) => r.session_key_used)).toEqual([true, true]);
    expect(rows.map((r) => r.session_reused)).toEqual([false, true]);
    expect(JSON.stringify(rows)).not.toContain("review-1");
  });

  test("a missing transcript starts fresh with the reason", () => {
    const fx = createFixture();
    withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    const first = runSession(fx, brief);
    const second = runSession(fx, brief);
    const session = must(second.manifest.briefs[0], "brief").session;
    expect(session?.reused).toBe(false);
    expect(session?.note).toBe("transcript missing");
    expect(second.argv).toContain("--session-id");
    expect(readRecord(fx).session_id).not.toBe(
      first.argv[first.argv.indexOf("--session-id") + 1] as string,
    );
  });

  test("another account or mode starts fresh with the reason", () => {
    const fx = createFixture();
    const configDir = withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    runSession(fx, brief);
    writeTranscript(configDir, readRecord(fx).session_id);

    const otherAccount = runSession(fx, brief, [], "review");
    expect(must(otherAccount.manifest.briefs[0], "brief").session?.note).toBe(
      "prior session used account sub-claude",
    );
    expect(otherAccount.argv).not.toContain("--resume");

    const fx2 = createFixture();
    const configDir2 = withSessionRoles(fx2);
    const brief2 = writeBrief(fx2.dir, "task.md", "Inspect a.ts");
    runSession(fx2, brief2);
    writeTranscript(configDir2, readRecord(fx2).session_id);
    const otherMode = runSession(fx2, brief2, ["--mode", "inplace"]);
    expect(must(otherMode.manifest.briefs[0], "brief").session?.note).toBe(
      "prior session used --mode ro",
    );
    expect(otherMode.argv).not.toContain("--resume");
  });

  test("codex, opencode and patch mode run fresh and record nothing", () => {
    const fx = createFixture();
    withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");

    const codex = runSession(fx, brief, ["--mode", "ro"], "codex_scout");
    expect(must(codex.manifest.briefs[0], "brief").session).toEqual({
      key: "review-1",
      reused: false,
      recorded: false,
      note: "session reuse unsupported for harness codex",
    });
    const oc = runSession(fx, brief, ["--mode", "ro"], "oc_scout");
    expect(must(oc.manifest.briefs[0], "brief").session?.note).toBe(
      "session reuse unsupported for harness opencode",
    );
    const patch = runSession(fx, brief, ["--mode", "patch"]);
    expect(must(patch.manifest.briefs[0], "brief").session?.note).toBe(
      "session reuse unsupported in --mode patch",
    );
    expect(patch.argv).toContain("--no-session-persistence");
    expect(recordFiles(fx)).toEqual([]);
  });

  test("a held lock gives a fresh stateless run noted as busy", () => {
    const fx = createFixture();
    withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    const sessions = join(fx.stateDir, "sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(
      `${sessionRecordPath(fx.stateDir, PARENT, "review-1")}.lock`,
      "",
    );
    const ran = runSession(fx, brief);
    expect(must(ran.manifest.briefs[0], "brief").session).toEqual({
      key: "review-1",
      reused: false,
      recorded: false,
      note: "session busy",
    });
    expect(ran.argv).toContain("--no-session-persistence");
  });

  test("a failed resumed run drops the record and its transcript", () => {
    const fx = createFixture();
    const configDir = withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    runSession(fx, brief);
    const id = readRecord(fx).session_id;
    const transcript = writeTranscript(configDir, id);
    const res = runJig(
      fx,
      [
        "worker",
        "run",
        "--role",
        "scout",
        "--session-key",
        "review-1",
        "--brief",
        brief,
      ],
      { FAKE_MODE: "fail" },
    );
    expectSpawnExit(res, 1, "failed resumed run");
    const manifest = JSON.parse(res.stdout.toString()) as WorkerManifest;
    expect(must(manifest.briefs[0], "brief").session?.recorded).toBe(false);
    expect(recordFiles(fx)).toEqual([]);
    expect(existsSync(transcript)).toBe(false);
  });

  test("more than one brief with a key is a usage error", () => {
    const fx = createFixture();
    withSessionRoles(fx);
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    const res = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--session-key",
      "k",
      "--brief",
      brief,
      "--brief",
      brief,
    ]);
    expectSpawnExit(res, 2, "keyed fan-out");
    expect(res.stderr.toString()).toContain("--session-key");
    expect(readdirSync(fx.logDir)).toEqual([]);
  });

  test("a malformed key is a usage error", () => {
    const fx = createFixture();
    const brief = writeBrief(fx.dir, "task.md", "Inspect a.ts");
    const res = runJig(fx, [
      "worker",
      "run",
      "--role",
      "scout",
      "--session-key",
      "bad key!",
      "--brief",
      brief,
    ]);
    expectSpawnExit(res, 2, "bad key");
    expect(readdirSync(fx.logDir)).toEqual([]);
  });
});

describe("reaping session records", () => {
  function record(
    configDir: string,
    id: string,
    lastUsedMs: number,
  ): SessionRecord {
    return {
      version: 1,
      key: "k",
      parent_session: PARENT,
      harness: claudeCode.name,
      account: "sub-claude",
      mode: "ro",
      role: "scout",
      target_dir: "/repo",
      model: null,
      config_dir: configDir,
      session_id: id,
      created_at: isoFromMs(lastUsedMs),
      last_used_at: isoFromMs(lastUsedMs),
    };
  }

  test("an expired record and its transcript go, nothing else does", () => {
    const root = scratch();
    const stateDir = join(root, "state");
    const configDir = join(root, "cfg");
    const nowMs = 1_800_000_000_000;
    const ttlMs = 60_000;
    const staleId = UUID;
    const freshId = "11111111-2222-4333-8444-555555555555";
    const stale = writeTranscript(configDir, staleId);
    const fresh = writeTranscript(configDir, freshId);
    const unrelated = join(configDir, "projects", "x", "notes.txt");
    writeFileSync(unrelated, "keep");
    const sessions = join(stateDir, "sessions");
    mkdirSync(sessions, { recursive: true });
    const stalePath = sessionRecordPath(stateDir, "old", "k");
    const freshPath = sessionRecordPath(stateDir, "new", "k");
    writeFileSync(
      stalePath,
      JSON.stringify(record(configDir, staleId, nowMs - 2 * ttlMs)),
    );
    writeFileSync(
      freshPath,
      JSON.stringify(record(configDir, freshId, nowMs - 1000)),
    );

    const result = reapExpiredRuns(ttlMs, { stateDir, nowMs });
    expect(result.kept).not.toContain("sessions");
    expect(result.reaped).not.toContain("sessions");
    expect(existsSync(stalePath)).toBe(false);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });
});
