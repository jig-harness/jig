/**
 * Bounded, printable, deterministic role keys (`role-key.ts`) and Codex
 * subagent lineage/role extraction (`codex-lineage.ts`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forEachDirEntry } from "../../../packages/harness/src/skills/drive-pr/lib/quota/types.ts";
import { codex } from "../../../plugin/shared/agent-harness/codex.ts";
import {
  CodexLineage,
  codexRolloutSessionId,
} from "../../../plugin/shared/agent-harness/codex-lineage.ts";
import {
  normalizeRoleKey,
  ROLE_KEY_MAX,
} from "../../../plugin/shared/agent-harness/role-key.ts";
import { parseMs } from "../../../plugin/shared/time.ts";

describe("normalizeRoleKey", () => {
  it("keeps safe bounded identifiers and single interior spaces verbatim", () => {
    expect(normalizeRoleKey("general-purpose")).toBe("general-purpose");
    expect(normalizeRoleKey("__proto__")).toBe("__proto__");
    expect(normalizeRoleKey("Backend Agent")).toBe("Backend Agent");
    expect(normalizeRoleKey("foo:bar/baz.1@v2")).toBe("foo:bar/baz.1@v2");
    expect(normalizeRoleKey("a".repeat(ROLE_KEY_MAX))).toBe(
      "a".repeat(ROLE_KEY_MAX),
    );
  });

  it("returns null for non-strings, empty and whitespace-only values", () => {
    expect(normalizeRoleKey(null)).toBeNull();
    expect(normalizeRoleKey(undefined)).toBeNull();
    expect(normalizeRoleKey(42)).toBeNull();
    expect(normalizeRoleKey("")).toBeNull();
    expect(normalizeRoleKey("   ")).toBeNull();
    expect(normalizeRoleKey("\t \n")).toBeNull();
  });

  it("derives deterministic, bounded, printable keys for over-long and control-character roles without colliding", () => {
    const base = "x".repeat(ROLE_KEY_MAX + 5);
    const longA = normalizeRoleKey(`${base}-a`);
    const longB = normalizeRoleKey(`${base}-b`);
    expect(longA).not.toBeNull();
    expect(longB).not.toBeNull();
    expect(longA).not.toBe(longB);
    expect(longA).toBe(normalizeRoleKey(`${base}-a`));
    expect((longA ?? "").length).toBeLessThanOrEqual(ROLE_KEY_MAX);
    expect((longB ?? "").length).toBeLessThanOrEqual(ROLE_KEY_MAX);

    const ctrl = normalizeRoleKey("bad\nrole\x07");
    const doubleSpace = normalizeRoleKey("bad  role");
    const tilde = normalizeRoleKey("bad~role");
    const ctrlOnly = normalizeRoleKey("\x01\x02");
    const safeSpace = normalizeRoleKey("bad role");
    const safeUnder = normalizeRoleKey("bad_role");

    const all = [ctrl, doubleSpace, tilde, ctrlOnly, safeSpace, safeUnder];
    expect(all.every((k) => k !== null)).toBe(true);
    expect(new Set(all).size).toBe(all.length);
    for (const key of all) {
      expect((key as string).length).toBeLessThanOrEqual(ROLE_KEY_MAX);
      expect(/^[\x20-\x7e]+$/.test(key as string)).toBe(true);
    }
    expect(ctrlOnly).toStartWith("role~");
  });
});

describe("CodexLineage", () => {
  const PARENT = "019a0000-0000-7000-8000-000000000010";
  const CHILD = "019a0000-0000-7000-8000-000000000020";

  it("reads parent and role from thread_spawn, payload.agent_role, string subagent, session_id and later session_meta", () => {
    const spawn = new CodexLineage();
    spawn.meta({
      id: CHILD,
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: PARENT,
            agent_role: "Backend Worker",
          },
        },
      },
    });
    expect({ own: spawn.own, parent: spawn.parent, role: spawn.role }).toEqual({
      own: CHILD,
      parent: PARENT,
      role: "Backend Worker",
    });

    const stringSubagent = new CodexLineage();
    stringSubagent.meta({
      id: CHILD,
      session_id: PARENT,
      source: { subagent: "review" },
    });
    expect({
      parent: stringSubagent.parent,
      role: stringSubagent.role,
    }).toEqual({
      parent: PARENT,
      role: "review",
    });

    const later = new CodexLineage();
    later.meta({ id: CHILD, session_id: CHILD, agent_role: "explorer" });
    later.meta({
      id: PARENT,
      session_id: PARENT,
      agent_role: "ignored-parent",
    });
    expect({ own: later.own, parent: later.parent, role: later.role }).toEqual({
      own: CHILD,
      parent: PARENT,
      role: "explorer",
    });
  });

  it("handles an id-less opening session_meta without self-parenting and prefers root session_id over spawnParent", () => {
    const GRANDPARENT = "019a0000-0000-7000-8000-000000000001";
    const idless = new CodexLineage();
    idless.meta({});
    idless.meta({ id: PARENT });
    expect({ own: idless.own, parent: idless.parent }).toEqual({
      own: PARENT,
      parent: null,
    });

    const depth2 = new CodexLineage();
    depth2.meta({
      id: CHILD,
      session_id: GRANDPARENT,
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: PARENT,
            agent_role: "explorer",
          },
        },
      },
    });
    expect({
      own: depth2.own,
      parent: depth2.parent,
      role: depth2.role,
    }).toEqual({
      own: CHILD,
      parent: GRANDPARENT,
      role: "explorer",
    });
  });

  it("extracts rollout session UUIDs case-insensitively", () => {
    expect(
      codexRolloutSessionId(
        `rollout-2026-12-12T00-00-00-${PARENT.toUpperCase()}.jsonl`,
      ),
    ).toBe(PARENT);
    expect(codexRolloutSessionId("notes.jsonl")).toBeNull();
  });
});

describe("codex.subagentTranscripts edge cases", () => {
  const PARENT = "019a0000-0000-7000-8000-000000000201";
  const CHILD = "019a0000-0000-7000-8000-000000000202";
  const OLD_ARCHIVE = "019a0000-0000-7000-8000-000000000299";
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  function setupDayDir(): { root: string; dayDir: string; parentPath: string } {
    const root = mkdtempSync(join(tmpdir(), "codex-subagent-edge-"));
    dirs.push(root);
    const dayDir = join(root, "sessions", "2026", "12", "12");
    mkdirSync(dayDir, { recursive: true });
    const parentPath = join(
      dayDir,
      `rollout-2026-12-12T10-00-00-${PARENT}.jsonl`,
    );
    writeFileSync(
      parentPath,
      `${JSON.stringify({ type: "session_meta", payload: { id: PARENT } })}\n`,
    );
    return { root, dayDir, parentPath };
  }

  it("fails closed on a torn or oversized (>256 KiB) sibling session_meta", () => {
    const torn = setupDayDir();
    writeFileSync(
      join(torn.dayDir, `rollout-2026-12-12T10-01-00-${CHILD}.jsonl`),
      '{"type":"session_meta","payload":{"id":\n',
    );
    expect(
      codex.subagentTranscripts?.(torn.parentPath, forEachDirEntry),
    ).toBeNull();

    const oversized = setupDayDir();
    writeFileSync(
      join(oversized.dayDir, `rollout-2026-12-12T10-01-00-${CHILD}.jsonl`),
      `${JSON.stringify({ type: "session_meta", payload: { id: CHILD, base: "x".repeat(270 * 1024) } })}\n`,
    );
    expect(
      codex.subagentTranscripts?.(oversized.parentPath, forEachDirEntry),
    ).toBeNull();
  });

  it("finds a later session_meta after intermediate lines and skips historical archived files", () => {
    const { root, dayDir, parentPath } = setupDayDir();
    const childPath = join(
      dayDir,
      `rollout-2026-12-12T10-02-00-${CHILD}.jsonl`,
    );
    writeFileSync(
      childPath,
      `${[
        JSON.stringify({
          type: "session_meta",
          payload: { id: CHILD, agent_role: "reviewer" },
        }),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-6.2-sol", padding: "p".repeat(35 * 1024) },
        }),
        JSON.stringify({
          type: "session_meta",
          payload: { id: PARENT },
        }),
      ].join("\n")}\n`,
    );
    // An ancient corrupt file in archived_sessions is skipped by mtime window without failing the listing.
    const archivedDir = join(root, "archived_sessions");
    mkdirSync(archivedDir, { recursive: true });
    const ancient = join(
      archivedDir,
      `rollout-2026-01-01T00-00-00-${OLD_ARCHIVE}.jsonl`,
    );
    writeFileSync(ancient, '{"type":"session_meta","broken":\n');
    const jan1Sec = parseMs("2026-01-01T00:00:00.000Z") / 1000;
    utimesSync(ancient, jan1Sec, jan1Sec);

    expect(codex.subagentTranscripts?.(parentPath, forEachDirEntry)).toEqual([
      { path: childPath, role: "reviewer" },
    ]);
  });
});
