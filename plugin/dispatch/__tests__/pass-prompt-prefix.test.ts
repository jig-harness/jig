/**
 * Headless dispatch prompts place static rules and schemas in a stable prefix
 * before volatile per-run fields (launch id, token, target item/PR, marker,
 * pinned runtime path, resume/relaunch/answer state, and wall-clock deadline)
 * so prompt KV caches hit across passes.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import type { LaunchRecord } from "../lib/launches.ts";
import {
  followupPassArgv,
  pickupPassArgv,
  stewardPassArgv,
} from "../lib/session.ts";

function commonPrefix(a: string, b: string): string {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i);
}

describe("headless dispatch prompt prefix stability", () => {
  beforeEach(() => setSystemTime(new Date("2026-12-12T18:00:00.000Z")));
  afterEach(() => setSystemTime());

  it("pickup: shares the full static rules/schema prefix across distinct items, tokens, relaunches, and deadlines", () => {
    for (const vendor of ["claude", "codex", "opencode"] as const) {
      const first = pickupPassArgv(
        {
          id: "20261212T180000Z-aaaaaaa1",
          token: "a".repeat(32),
          action: "pickup",
          repo: "owner/repo-a",
          pr: null,
          item: "#101",
          vendor,
          model: null,
          effort: null,
          sessionId: null,
          passTimeoutSec: 3600,
        } as unknown as LaunchRecord,
        [],
      ).at(-1) as string;

      setSystemTime(new Date("2026-12-12T18:05:17.000Z"));
      const second = pickupPassArgv(
        {
          id: "20261212T180517Z-bbbbbbb2",
          token: "b".repeat(32),
          action: "pickup",
          repo: "owner/repo-b",
          pr: null,
          item: "#202",
          servedPerson: "alice",
          relaunchOf: "20261212T170000Z-cccccccc",
          relaunchHead: "deadbeef",
          vendor,
          model: null,
          effort: null,
          sessionId: null,
          passTimeoutSec: 5400,
        } as unknown as LaunchRecord,
        [],
      ).at(-1) as string;

      const shared = commonPrefix(first, second);
      expect(shared).toContain('"schema":"parked-decision/v1"');
      expect(shared).toContain('"schema":"closing-report/v1"');
      expect(shared).toContain("\n---\n");
      // The static prefix names where the skill's argument lives, so the
      // invocation can carry none without breaking the skills' contract.
      expect(shared).toContain(
        "launch details at the end name the target item (`Target item:`)",
      );
      expect(shared).not.toContain("aaaaaaa1");
      expect(shared).not.toContain("bbbbbbb2");
      expect(shared).not.toContain("#101");
      expect(shared).not.toContain("#202");
      expect(shared).not.toContain("deadline of");
      expect(first.split("\n").at(-1)).toContain("deadline of");
      expect(second.split("\n").at(-1)).toContain("deadline of");
    }
  });

  it("work-batch: shares the full static prefix across distinct batch launches", () => {
    const first = pickupPassArgv(
      {
        id: "20261212T180000Z-aaaaaaa1",
        token: "a".repeat(32),
        action: "pickup",
        repo: "owner/repo",
        pr: null,
        item: "#1",
        batchItems: [
          { key: "#1", person: "alice" },
          { key: "#2", person: "alice" },
        ],
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 3600,
      } as unknown as LaunchRecord,
      [],
    ).at(-1) as string;

    setSystemTime(new Date("2026-12-12T18:10:00.000Z"));
    const second = pickupPassArgv(
      {
        id: "20261212T181000Z-bbbbbbb2",
        token: "b".repeat(32),
        action: "pickup",
        repo: "owner/repo",
        pr: null,
        item: "#9",
        batchItems: [
          { key: "#9", person: "bob" },
          { key: "#10", person: "bob" },
        ],
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 4200,
      } as unknown as LaunchRecord,
      [],
    ).at(-1) as string;

    const shared = commonPrefix(first, second);
    expect(shared.startsWith("/jig:work-batch\nroute: rules\n")).toBe(true);
    expect(shared).toContain('"schema":"closing-report/v1"');
    expect(shared).toContain("\n---\n");
    expect(shared).toContain(
      "for a fixed served batch, its member keys, and that launch details",
    );
    expect(shared).not.toContain("#1");
    expect(shared).not.toContain("#9");
    expect(shared).not.toContain("deadline of");
    expect(first.split("\n").at(-1)).toContain("deadline of");
  });

  it("followup: shares the full static/repo-static prefix across distinct PRs, markers, tokens, and deadlines", () => {
    const first = followupPassArgv(
      {
        id: "20261212T180000Z-aaaaaaa1",
        token: "a".repeat(32),
        action: "followup",
        repo: "owner/repo",
        pr: 12,
        item: null,
        command: "/jig:followup",
        marker: 1001,
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 3600,
      } as unknown as LaunchRecord,
      [],
    ).at(-1) as string;

    setSystemTime(new Date("2026-12-12T18:12:34.000Z"));
    const second = followupPassArgv(
      {
        id: "20261212T181234Z-bbbbbbb2",
        token: "b".repeat(32),
        action: "followup",
        repo: "owner/repo",
        pr: 99,
        item: null,
        command: "/jig:followup",
        marker: 2002,
        standing: { question: "Should we tag?", classes: ["person-owed"] },
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 5400,
      } as unknown as LaunchRecord,
      [],
    ).at(-1) as string;

    const shared = commonPrefix(first, second);
    expect(shared.startsWith("/jig:followup\n")).toBe(true);
    expect(shared).toContain('"schema":"parked-decision/v1"');
    expect(shared).toContain('"schema":"closing-report/v1"');
    expect(shared).toContain("\n---\n");
    expect(shared).toContain(
      "launch details at the end name the pull request this pass works",
    );
    expect(shared).not.toContain("1001");
    expect(shared).not.toContain("2002");
    expect(shared).not.toContain("#12");
    expect(shared).not.toContain("#99");
    expect(shared).not.toContain("aaaaaaa1");
    expect(shared).not.toContain("deadline of");
    expect(first.split("\n").at(-1)).toContain("deadline of");
    expect(second.split("\n").at(-1)).toContain("deadline of");
  });

  it("steward: shares the full static prefix across distinct mkdtemp runtime directories, tokens, and deadlines", () => {
    const first = stewardPassArgv(
      {
        id: "20261212T180000Z-aaaaaaa1",
        token: "a".repeat(32),
        action: "steward",
        repo: "",
        pr: null,
        item: null,
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 1800,
      } as unknown as LaunchRecord,
      [],
      "/tmp/jig-steward-1111-abc",
    ).at(-1) as string;

    setSystemTime(new Date("2026-12-12T18:15:00.000Z"));
    const second = stewardPassArgv(
      {
        id: "20261212T181500Z-bbbbbbb2",
        token: "b".repeat(32),
        action: "steward",
        repo: "",
        pr: null,
        item: null,
        vendor: "claude",
        model: null,
        effort: null,
        sessionId: null,
        passTimeoutSec: 2400,
      } as unknown as LaunchRecord,
      [],
      "/tmp/jig-steward-2222-xyz",
    ).at(-1) as string;

    const shared = commonPrefix(first, second);
    expect(shared).toContain("Read only the token-bound digest");
    expect(shared).toContain('"schema":"closing-report/v1"');
    expect(shared).toContain("\n---\n");
    expect(shared).not.toContain("jig-steward-1111");
    expect(shared).not.toContain("jig-steward-2222");
    expect(shared).not.toContain("aaaaaaa1");
    expect(shared).not.toContain("bbbbbbb2");
    expect(shared).not.toContain("deadline of");
    expect(first.split("\n").at(-1)).toContain("deadline of");
    expect(second.split("\n").at(-1)).toContain("deadline of");
  });
});
