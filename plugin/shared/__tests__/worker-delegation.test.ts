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

  test("a capacity-exhausted refusal forbids retry and requires immediate native fallback", () => {
    const decided = admission(
      "scout",
      {
        exit: 3,
        stderr: "",
        stdout: JSON.stringify({
          available: false,
          role: "scout",
          model: null,
          timeout_ms: null,
          available_slots: 0,
          reason_code: "capacity-exhausted",
          reason: "role 'scout' max_concurrency (2) reached",
        }),
      },
      "haiku",
      2,
    );
    expect(decided.use).toBe(false);
    expect(decided.code).toBe("refused");
    expect(decided.reason_code).toBe("capacity-exhausted");
    expect(decided.retry).toBe(false);
    expect(decided.reason).toContain("capacity-exhausted");
    expect(decided.reason).toContain(
      "capacity exhaustion does not clear by retrying in a loop",
    );
    expect(decided.reason).toContain("do not retry");
    expect(decided.reason).toContain("native way");
  });

  test("an unconfigured high-risk role stays with the session", () => {
    const decided = admission("review-high-risk", REFUSED, "opus");
    expect(decided.use).toBe(false);
    expect(decided.code).toBe("refused");
    expect(decided.reason_code).toBe("role-not-configured");
    expect(decided.retry).toBe(false);
    expect(decided.reason).toContain("do not retry");
    expect(decided.reason).toContain("native way");
  });

  test("every admission decision carries retry false", () => {
    expect(admission("review", admitted("gpt-6"), "standard").retry).toBe(
      false,
    );
    expect(admission("review-high-risk", admitted("gpt-6"), "opus").retry).toBe(
      false,
    );
    expect(
      admission(
        "scout",
        { exit: 2, stdout: "", stderr: "bad dispatch.yaml\n" },
        null,
      ).retry,
    ).toBe(false);
    expect(
      admission("scout", admitted("m", { available: false }), null).reason,
    ).toContain("do not retry");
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

  test("every settlement carries retry false", () => {
    const ok = settle(
      0,
      manifest([{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }]),
      ["a.md"],
    );
    expect(ok.retry).toBe(false);
    const partial = settle(
      1,
      manifest([
        { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" },
        { brief_path: "b.md", status: "timeout", outbox_md: null },
      ]),
      ["a.md", "b.md"],
    );
    expect(partial.retry).toBe(false);
    const native = settle(2, null, ["a.md"]);
    expect(native.retry).toBe(false);
    const abort = settle(
      1,
      manifest(
        [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
        false,
      ),
    );
    expect(abort.retry).toBe(false);
  });

  test("a full-run refusal manifest falls back natively and forbids retry", () => {
    const text = JSON.stringify({
      version: 1,
      tree_clean: null,
      exit_code: 3,
      refusal: {
        code: "capacity-exhausted",
        reason: "workers.max_concurrency (2) reached (2 active)",
      },
      briefs: [
        { brief_path: "a.md", status: "refused", outbox_md: null },
        { brief_path: "b.md", status: "refused", outbox_md: null },
      ],
    });
    const settled = settle(3, text, ["a.md", "b.md"]);
    expect(settled.outcome).toBe("native");
    expect(settled.retry).toBe(false);
    expect(settled.answers).toEqual([]);
    expect(settled.native.map((b) => b.brief_path)).toEqual(["a.md", "b.md"]);
    expect(settled.reason).toContain("capacity-exhausted");
    expect(settled.reason).toContain("workers.max_concurrency (2) reached");
    expect(settled.reason).toContain("do not retry");
    expect(settled.reason).toContain("native way");
  });

  test("an exit-3 refusal with no readable manifest also forbids retry", () => {
    const settled = settle(3, null, ["a.md"]);
    expect(settled.outcome).toBe("native");
    expect(settled.retry).toBe(false);
    expect(settled.native.map((b) => b.brief_path)).toEqual(["a.md"]);
    expect(settled.reason).toContain("refused");
    expect(settled.reason).toContain("do not retry");
    expect(settled.reason).toContain("native way");
  });

  test("a partial mid-batch refusal reads the ok answer and runs the refused brief natively", () => {
    const text = JSON.stringify({
      version: 1,
      tree_clean: true,
      briefs: [
        { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" },
        {
          brief_path: "b.md",
          status: "refused",
          outbox_md: null,
          error: "role 'scout' max_concurrency (2) reached",
        },
      ],
    });
    const settled = settle(1, text, ["a.md", "b.md"]);
    expect(settled.outcome).toBe("partial");
    expect(settled.retry).toBe(false);
    expect(settled.answers).toEqual([
      {
        brief_path: "a.md",
        status: "ok",
        outbox_md: "/o/a.md",
        question: null,
      },
    ]);
    expect(settled.native).toEqual([
      {
        brief_path: "b.md",
        status: "refused",
        outbox_md: null,
        question: null,
      },
    ]);
    expect(settled.reason).toContain("not retried");
    expect(settled.reason).toContain("native way");
    expect(settled.reason).toContain("do not retry");
    expect(settled.reason).toContain(
      "role 'scout' max_concurrency (2) reached",
    );
    expect(settled.reason).toContain("these 1 brief(s): run every one of them");
  });

  test("a partial refusal beside another fallback covers every native brief", () => {
    const text = manifest([
      { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" },
      {
        brief_path: "b.md",
        status: "refused",
        outbox_md: null,
        error: "role 'scout' max_concurrency (2) reached",
      },
      { brief_path: "c.md", status: "timeout", outbox_md: null },
    ]);
    const settled = settle(1, text, ["a.md", "b.md", "c.md"]);
    expect(settled.outcome).toBe("partial");
    expect(settled.retry).toBe(false);
    expect(settled.native.map((b) => b.status)).toEqual(["refused", "timeout"]);
    expect(settled.reason).toContain(
      "role 'scout' max_concurrency (2) reached",
    );
    expect(settled.reason).toContain("not retried");
    expect(settled.reason).toContain(
      "these 2 brief(s): run every one of them the native way now",
    );
  });

  test("a mid-batch capacity refusal keeps its status for a model-bound role", () => {
    const text = manifest([
      { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md", model: "opus" },
      {
        brief_path: "b.md",
        status: "refused",
        outbox_md: null,
        model: null,
        error: "role 'review-high-risk' max_concurrency (2) reached",
      },
    ]);
    const settled = settle(1, text, ["a.md", "b.md"], {
      role: "review-high-risk",
      resolvedModel: "opus",
    });
    expect(settled.outcome).toBe("partial");
    expect(settled.retry).toBe(false);
    expect(settled.native).toEqual([
      {
        brief_path: "b.md",
        status: "refused",
        outbox_md: null,
        question: null,
      },
    ]);
    expect(settled.reason).toContain("refused");
    expect(settled.reason).toContain(
      "role 'review-high-risk' max_concurrency (2) reached",
    );
    expect(settled.reason).not.toContain("another model");
  });

  test("a refusal manifest whose tree_clean is false still aborts", () => {
    const text = JSON.stringify({
      version: 1,
      tree_clean: false,
      exit_code: 3,
      refusal: {
        code: "capacity-exhausted",
        reason: "workers.max_concurrency (2) reached (2 active)",
      },
      briefs: [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
    });
    const settled = settle(3, text, ["a.md"]);
    expect(settled.outcome).toBe("abort");
    expect(settled.retry).toBe(false);
    expect(settled.answers).toEqual([]);
    expect(settled.native).toEqual([]);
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
      expect(settled.retry).toBe(false);
      expect(settled.reason).toContain("do not retry");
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
      expect(settled.retry).toBe(false);
      expect(settled.reason).toContain("do not retry");
      expect(settled.reason).toContain("native way");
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

/** Runs the worker-delegation script with the arguments given. */
function run(
  args: string[],
  env?: Record<string, string>,
): Bun.SyncSubprocess<"pipe", "pipe"> {
  const command = [process.execPath, SCRIPT, ...args];
  return env
    ? Bun.spawnSync(command, {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, ...env },
      })
    : Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
}

/** Writes a manifest into a scratch directory and returns its path. */
function manifestFile(briefs: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-worker-manifest-"));
  scratch.push(dir);
  const file = join(dir, "manifest.json");
  writeFileSync(file, manifest(briefs));
  return file;
}

describe("command line", () => {
  test("admit falls back to native execution when the worker command is unavailable", () => {
    const home = mkdtempSync(join(tmpdir(), "jig-worker-delegation-"));
    scratch.push(home);
    const result = run(
      ["admit", "--role", "scout", "--dir", home, "--model", "standard"],
      { HOME: home, JIG_HOME: home },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      use: false,
      retry: false,
      code: "check-failed",
      reason_code: null,
      reason: expect.stringContaining(
        "Unexpected option or subcommand: `worker`",
      ),
      resolved_model: "standard",
    });
  });

  test("settle reads a manifest file", () => {
    const result = run([
      "settle",
      "--role",
      "scout",
      "--manifest",
      manifestFile([
        { brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" },
      ]),
      "--exit",
      "0",
      "--brief",
      "a.md",
    ]);
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString()).outcome).toBe("answers");
  });

  test("settle without a brief is a usage error", () => {
    expectSpawnExit(
      run([
        "settle",
        "--role",
        "scout",
        "--manifest",
        manifestFile([]),
        "--exit",
        "0",
      ]),
      2,
    );
  });

  test("settle without a role is a usage error", () => {
    expectSpawnExit(
      run([
        "settle",
        "--manifest",
        manifestFile([]),
        "--exit",
        "0",
        "--brief",
        "a.md",
      ]),
      2,
    );
  });

  test("an unknown subcommand is a usage error", () => {
    expectSpawnExit(run(["launch"]), 2);
  });
});
