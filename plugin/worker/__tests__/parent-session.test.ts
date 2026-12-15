/**
 * The session a worker records as its parent: the explicit `--parent-session`
 * a caller hands it first, then the session its own harness names, then the
 * one the dispatcher gave the stage it runs in, and the stage's launch last.
 */
import { describe, expect, test } from "bun:test";
import { parentSessionOf } from "../parent-session.ts";

describe("parentSessionOf", () => {
  test("takes the explicit id over every variable in the environment", () => {
    expect(
      parentSessionOf(
        {
          CLAUDE_CODE_SESSION_ID: "claude-session",
          CODEX_THREAD_ID: "codex-thread",
          JIG_SESSION_ID: "jig-session",
          JIG_LAUNCH: "20261106T080000Z-abcdef12",
        },
        "explicit-session",
      ),
    ).toBe("explicit-session");
  });

  test("trims the explicit id and reads a blank one as absent", () => {
    expect(
      parentSessionOf(
        { CODEX_THREAD_ID: "codex-thread" },
        "  explicit-session  ",
      ),
    ).toBe("explicit-session");
    expect(parentSessionOf({ CODEX_THREAD_ID: "codex-thread" }, "   ")).toBe(
      "codex-thread",
    );
  });

  test("prefers Claude Code's session, then Codex's, then the dispatcher's", () => {
    const all = {
      CLAUDE_CODE_SESSION_ID: "claude-session",
      CODEX_THREAD_ID: "codex-thread",
      JIG_SESSION_ID: "jig-session",
      JIG_LAUNCH: "20261106T080000Z-abcdef12",
    };
    expect(parentSessionOf(all)).toBe("claude-session");
    expect(parentSessionOf({ ...all, CLAUDE_CODE_SESSION_ID: undefined })).toBe(
      "codex-thread",
    );
    expect(
      parentSessionOf({
        JIG_SESSION_ID: "jig-session",
        JIG_LAUNCH: "20261106T080000Z-abcdef12",
      }),
    ).toBe("jig-session");
  });

  test("falls back to the stage's launch, so a dispatched pass keeps its parent", () => {
    expect(parentSessionOf({ JIG_LAUNCH: "20261106T080000Z-abcdef12" })).toBe(
      "20261106T080000Z-abcdef12",
    );
  });

  test("does not read the stage's launch as the parent of a worker's own child", () => {
    expect(
      parentSessionOf({
        JIG_LAUNCH: "20261106T080000Z-abcdef12",
        JIG_WORKER_CHILD: "1",
      }),
    ).toBeNull();
  });

  test("reads a blank variable as unset wherever it sits", () => {
    expect(
      parentSessionOf(
        {
          CLAUDE_CODE_SESSION_ID: "  ",
          CODEX_THREAD_ID: "",
          JIG_SESSION_ID: " ",
          JIG_LAUNCH: "20261106T080000Z-abcdef12",
        },
        "",
      ),
    ).toBe("20261106T080000Z-abcdef12");
  });

  test("names no parent where nothing does", () => {
    expect(parentSessionOf({})).toBeNull();
  });
});
