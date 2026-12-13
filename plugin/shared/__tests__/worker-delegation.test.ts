import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  admission,
  type CheckRun,
  DEFAULT_WORKER_TIMEOUT_MS,
  SHELL_HEADROOM_MS,
  settle,
  shellTimeoutMs,
} from "../worker-delegation.ts";

const SCRIPT = resolve(import.meta.dir, "../worker-delegation.ts");
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function admitted(model: string | null, extra: object = {}): CheckRun {
  return {
    exit: 0,
    stderr: "",
    stdout: JSON.stringify({
      available: true,
      role: "review",
      account: "flat-account",
      provider: "openai",
      harness: "codex",
      model,
      timeout_ms: 300_000,
      available_slots: 2,
      reason_code: null,
      reason: null,
      ...extra,
    }),
  };
}

const REFUSED: CheckRun = {
  exit: 3,
  stderr: "",
  stdout: JSON.stringify({
    available: false,
    role: "review-high-risk",
    model: null,
    timeout_ms: null,
    available_slots: 0,
    reason_code: "role-not-configured",
    reason: "worker role 'review-high-risk' is not configured",
  }),
};

describe("admission", () => {
  test("a routine review uses an admitted worker whose model differs from the resolved tier", () => {
    const decided = admission("review", admitted("gpt-6"), "standard");
    expect(decided.use).toBe(true);
    expect(decided.code).toBe("admitted");
    expect(decided.reason).toContain("in place of the resolved standard");
  });

  test("a routine review uses an admitted worker whatever native model it resolved", () => {
    expect(admission("review", admitted("gpt-6"), "sonnet").use).toBe(true);
    expect(admission("review", admitted(null), "sonnet").use).toBe(true);
  });

  test("a scout uses an admitted worker whatever model it resolved", () => {
    const decided = admission("scout", admitted("gpt-6-mini"), "haiku", 3);
    expect(decided.use).toBe(true);
    expect(decided.shell_timeout_ms).toBe(2 * 300_000 + SHELL_HEADROOM_MS);
  });
});

describe("admission of a high-risk review and of a failed check", () => {
  test("a high-risk review uses its worker only on the resolved model", () => {
    const mismatch = admission(
      "review-high-risk",
      admitted("gpt-6"),
      "claude-opus-5-5",
    );
    expect(mismatch.use).toBe(false);
    expect(mismatch.code).toBe("model-mismatch");
    expect(
      admission(
        "review-high-risk",
        admitted("claude-opus-5-5"),
        "claude-opus-5-5",
      ).use,
    ).toBe(true);
    expect(admission("review-high-risk", admitted(null), null).use).toBe(true);
    expect(admission("review-high-risk", admitted(null), "opus").use).toBe(
      false,
    );
  });

  test("an unconfigured high-risk role stays with the session", () => {
    const decided = admission("review-high-risk", REFUSED, "opus");
    expect(decided.use).toBe(false);
    expect(decided.code).toBe("refused");
    expect(decided.reason_code).toBe("role-not-configured");
  });

  test("a usage error, an unreadable answer or an unavailable admission falls back", () => {
    expect(
      admission(
        "scout",
        { exit: 2, stdout: "", stderr: "bad dispatch.yaml\n" },
        null,
      ),
    ).toMatchObject({ use: false, code: "check-failed" });
    expect(
      admission("scout", { exit: 0, stdout: "not json", stderr: "" }, null),
    ).toMatchObject({ use: false, code: "check-failed" });
    expect(
      admission("scout", admitted("m", { available: false }), null).use,
    ).toBe(false);
  });
});

describe("shellTimeoutMs", () => {
  test("covers every wave of briefs over the free slots", () => {
    expect(shellTimeoutMs(5, 2, 100_000)).toBe(3 * 100_000 + SHELL_HEADROOM_MS);
    expect(shellTimeoutMs(1, 0, null)).toBe(
      DEFAULT_WORKER_TIMEOUT_MS + SHELL_HEADROOM_MS,
    );
  });
});

function manifest(briefs: object[], treeClean: boolean | null = true): string {
  return JSON.stringify({ version: 1, tree_clean: treeClean, briefs });
}

describe("settle", () => {
  test("every ok brief's answer is read", () => {
    const settled = settle(
      0,
      manifest([{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }]),
      ["a.md"],
    );
    expect(settled.outcome).toBe("answers");
    expect(settled.answers.map((b) => b.outbox_md)).toEqual(["/o/a.md"]);
  });

  test("a failed, timed-out or blocked brief runs natively, keeping its question", () => {
    const settled = settle(
      1,
      manifest([
        { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" },
        { brief_path: "b.md", status: "timeout", outbox_md: "/o/b.md" },
        {
          brief_path: "c.md",
          status: "blocked",
          outbox_md: "/o/c.md",
          question: "Which module?",
        },
      ]),
    );
    expect(settled.outcome).toBe("partial");
    expect(settled.native).toEqual([
      {
        brief_path: "b.md",
        status: "timeout",
        outbox_md: null,
        question: null,
      },
      {
        brief_path: "c.md",
        status: "blocked",
        outbox_md: null,
        question: "Which module?",
      },
    ]);
  });
});

describe("settle when the run is not read brief by brief", () => {
  test("a brief the manifest leaves out runs natively", () => {
    const settled = settle(
      0,
      manifest([{ brief_path: "/r/a.md", status: "ok", outbox_md: "/o/a.md" }]),
      ["/r/a.md", "/r/b.md"],
    );
    expect(settled.native).toEqual([
      {
        brief_path: "/r/b.md",
        status: "missing",
        outbox_md: null,
        question: null,
      },
    ]);
  });

  test("a run that changed the tree discards every answer", () => {
    const settled = settle(
      1,
      manifest(
        [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
        false,
      ),
    );
    expect(settled.outcome).toBe("abort");
    expect(settled.answers).toEqual([]);
  });

  test("a manifest that does not say the tree stayed clean runs every brief natively", () => {
    for (const text of [
      JSON.stringify({
        briefs: [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
      }),
      manifest(
        [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
        null,
      ),
      JSON.stringify({
        tree_clean: "true",
        briefs: [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
      }),
    ]) {
      const settled = settle(0, text, ["a.md"]);
      expect(settled.outcome).toBe("native");
      expect(settled.answers).toEqual([]);
      expect(settled.native.map((b) => b.brief_path)).toEqual(["a.md"]);
    }
  });

  test("a refused or broken run, or one with no manifest, runs every brief natively", () => {
    for (const [exit, text] of [
      [3, null],
      [2, null],
      [0, null],
      [137, manifest([])],
    ] as const) {
      const settled = settle(exit, text, ["a.md"]);
      expect(settled.outcome).toBe("native");
      expect(settled.native.map((b) => b.brief_path)).toEqual(["a.md"]);
    }
  });
});

describe("a model-bound role's answer", () => {
  const answers = (models: Array<string | null>): string =>
    manifest(
      models.map((model, index) => ({
        brief_path: `brief-${index}.md`,
        status: "ok",
        outbox_md: `/o/${index}.md`,
        model,
      })),
    );

  test("is read only from a brief that ran on the model the caller resolved", () => {
    const settled = settle(
      0,
      answers(["opus", "gpt-6"]),
      ["brief-0.md", "brief-1.md"],
      { role: "review-high-risk", resolvedModel: "opus" },
    );
    expect(settled.outcome).toBe("partial");
    expect(settled.answers).toEqual([
      {
        brief_path: "brief-0.md",
        status: "ok",
        outbox_md: "/o/0.md",
        question: null,
      },
    ]);
    expect(settled.native).toEqual([
      {
        brief_path: "brief-1.md",
        status: "model-mismatch",
        outbox_md: null,
        question: null,
      },
    ]);
    expect(settled.reason).toContain("is never read");
  });

  test("is never read from a run that does not name the model the caller resolved", () => {
    for (const model of ["gpt-6", null]) {
      const settled = settle(0, answers([model]), ["brief-0.md"], {
        role: "review-high-risk",
        resolvedModel: "opus",
      });
      expect(settled.outcome).toBe("native");
      expect(settled.native.map((brief) => brief.status)).toEqual([
        "model-mismatch",
      ]);
    }
    const resolvedNone = settle(0, answers([null]), ["brief-0.md"], {
      role: "review-high-risk",
    });
    expect(resolvedNone.outcome).toBe("answers");
  });

  test("is read whatever model it ran on for a role the check does not bind", () => {
    for (const role of ["scout", "review", null]) {
      const settled = settle(0, answers(["gpt-6"]), ["brief-0.md"], {
        role,
        resolvedModel: "opus",
      });
      expect(settled.outcome).toBe("answers");
    }
  });
});

describe("command line", () => {
  test("admit on a host with no worker roles falls back with the check's reason", () => {
    const home = mkdtempSync(join(tmpdir(), "jig-worker-delegation-"));
    scratch.push(home);
    const result = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "admit",
        "--role",
        "scout",
        "--dir",
        home,
        "--model",
        "standard",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, JIG_HOME: home },
      },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      use: false,
      code: "refused",
      reason_code: "role-not-configured",
      resolved_model: "standard",
    });
  });

  test("settle reads a manifest file", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-worker-settle-"));
    scratch.push(dir);
    const file = join(dir, "manifest.json");
    writeFileSync(
      file,
      manifest([{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }]),
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "settle",
        "--role",
        "scout",
        "--manifest",
        file,
        "--exit",
        "0",
        "--brief",
        "a.md",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString()).outcome).toBe("answers");
  });

  test("settle without a brief is a usage error", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-worker-settle-"));
    scratch.push(dir);
    const file = join(dir, "manifest.json");
    writeFileSync(file, manifest([]));
    const result = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "settle",
        "--role",
        "scout",
        "--manifest",
        file,
        "--exit",
        "0",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(result, 2);
  });

  test("settle without a role is a usage error", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-worker-settle-"));
    scratch.push(dir);
    const file = join(dir, "manifest.json");
    writeFileSync(file, manifest([]));
    const result = Bun.spawnSync(
      [
        process.execPath,
        SCRIPT,
        "settle",
        "--manifest",
        file,
        "--exit",
        "0",
        "--brief",
        "a.md",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(result, 2);
  });

  test("an unknown subcommand is a usage error", () => {
    const result = Bun.spawnSync([process.execPath, SCRIPT, "launch"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 2);
  });
});
