/**
 * quota-prepare-spawn.test.ts — `prepareQuotaSpawn`
 * (`scripts/lib/quota/index.ts`): which pass commands an adapter claims and
 * amends with `--session-id`, which it correlates on an existing session id
 * instead of minting one, and which it leaves alone — the spawn-side half of
 * binding quota evidence to the pass the driver spawns, split from
 * quota.test.ts, which keeps the adapters' wall parsing and the sleep/stop
 * decision.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { codexAdapter } from "../../../packages/harness/src/skills/drive-pr/lib/quota/codex.ts";
import { SESSION_VARIABLE } from "../../../plugin/shared/launched-session.ts";
import { prepareQuotaSpawn } from "../../../packages/harness/src/skills/drive-pr/lib/quota/index.ts";

// The opt-out test sets the one variable this suite reads; it is saved and
// restored around every test, exactly as quota.test.ts does for its keys.
const ENV_KEYS = ["DRIVE_PR_QUOTA_NO_SPAWN_PREP"] as const;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env.DRIVE_PR_QUOTA_NO_SPAWN_PREP;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe("prepareSpawn — minting an identity for the pass", () => {
  it("claims a bare `claude` command and inserts --session-id after argv[0]", () => {
    const prepared = prepareQuotaSpawn(["claude", "-p", "/drive-pr 123"], {});
    expect(prepared?.correlation.vendor).toBe("claude");
    expect(prepared?.argv).toEqual([
      "claude",
      "--session-id",
      prepared?.correlation.sessionId as string,
      "-p",
      "/drive-pr 123",
    ]);
  });

  it("claims an absolute path to the CLI, since that is how a real pass command names it", () => {
    const prepared = prepareQuotaSpawn(
      ["/Users/dev/.local/bin/claude", "-p", "go"],
      {},
    );
    expect(prepared?.correlation.vendor).toBe("claude");
    expect(prepared?.argv[0]).toBe("/Users/dev/.local/bin/claude");
  });

  it("leaves a WRAPPER script alone even when its name contains the CLI name", () => {
    // The basename must be the CLI, never merely contain it. Appending a
    // flag a wrapper does not parse turns every round into a usage error —
    // the one way this whole mechanism could stop a drive that would
    // otherwise have run.
    for (const cmd of ["./pass.sh", "claude-pass.sh", "my-claude-wrapper"]) {
      expect(prepareQuotaSpawn([cmd, "-p", "go"], {})).toBeNull();
    }
  });

  it.each([
    ["-r", ["claude", "-r", "abc", "-p", "go"]],
    ["-c", ["claude", "-c", "-p", "go"]],
    ["--fork-session", ["claude", "--fork-session", "-p", "go"]],
    // `--resume` paired with `--fork-session` mints a NEW id instead of
    // reusing the resumed one, so correlating on the resumed value would
    // name a session about to stop existing — still left alone.
    [
      "--resume with --fork-session",
      ["claude", "--resume", "abc", "--fork-session", "-p", "go"],
    ],
    // `--continue` paired with `--fork-session` mints a NEW id too — the
    // fork wins over the confirmed-resume treatment, same as above.
    [
      "--continue with --fork-session",
      ["claude", "--continue", "--fork-session", "-p", "go"],
    ],
    ["--cloud", ["claude", "--cloud", "-p", "go"]],
    ["--bg", ["claude", "--bg", "-p", "go"]],
    // Commander expands `-pr` to `-p -r`, so the conflict hides inside a
    // token that matches no whole-flag entry.
    ["a conflict bundled into a short-flag group", ["claude", "-pr", "abc"]],
    // Commander's ATTACHED-value short form. The digits in the session id
    // mean this matches no all-alphabetic bundle pattern either, so only
    // scanning leading letters catches it. Deliberately not extended to
    // read a value even though the flag is unambiguously `-r` here — the
    // long form's unambiguous syntax is the only one this adapter reads a
    // resume value from.
    [
      "a conflict in the attached-value short form",
      ["claude", "-r550e8400-e29b-41d4-a716-446655440000", "-p", "go"],
    ],
  ])("leaves the command alone when it already carries %s", (_label, argv) => {
    expect(prepareQuotaSpawn(argv, {})).toBeNull();
  });

  describe("--resume <value> — correlating on an EXISTING session rather than minting one", () => {
    it.each([
      [
        "the space-separated long form",
        ["claude", "--resume", "abc", "-p", "go"],
      ],
      ["the --resume=<id> equals form", ["claude", "--resume=abc", "-p", "go"]],
    ])(
      "reads the resumed session id from %s, unchanged argv",
      (_label, argv) => {
        const prepared = prepareQuotaSpawn(argv, {});
        expect(prepared?.correlation).toEqual({
          vendor: "claude",
          sessionId: "abc",
          resumed: true,
        });
        // Never injects --session-id: that would hand the CLI two
        // conflicting session selectors.
        expect(prepared?.argv).toEqual(argv);
      },
    );

    it("does not consume the NEXT token as the resume value when it looks like a flag", () => {
      // `--resume` immediately followed by another option (no positional
      // value at all) reads as "no value" — the interactive-picker case —
      // not as if `-p` were the resumed session id. It still confirms the
      // vendor deliberately targets an existing session, though, so it now
      // falls into the no-exact-id correlation below rather than being
      // left fully alone.
      const prepared = prepareQuotaSpawn(
        ["claude", "--resume", "-p", "go"],
        {},
      );
      expect(prepared?.correlation).toEqual({
        vendor: "claude",
        sessionId: null,
      });
      expect(prepared?.argv).toEqual(["claude", "--resume", "-p", "go"]);
    });
  });

  describe("a caller-supplied --session-id — correlating on it directly", () => {
    // A caller that already passed `--session-id` used to be treated as an
    // outright conflict and correlate on nothing, even though the value it
    // supplies is exactly as exact a key as one this adapter would mint
    // itself — the value is read the same unambiguous way `--resume
    // <value>` is, and argv is left completely unchanged since there is
    // nothing to inject.
    it.each([
      [
        "the space-separated long form",
        ["claude", "--session-id", "abc", "-p", "go"],
      ],
      [
        "the --session-id=<id> equals form",
        ["claude", "--session-id=abc", "-p", "go"],
      ],
    ])(
      "reads the caller-supplied session id from %s, unchanged argv",
      (_label, argv) => {
        const prepared = prepareQuotaSpawn(argv, {});
        expect(prepared?.correlation).toEqual({
          vendor: "claude",
          sessionId: "abc",
        });
        expect(prepared?.argv).toEqual(argv);
      },
    );

    it("leaves the command alone when --session-id has no readable value", () => {
      expect(
        prepareQuotaSpawn(["claude", "--session-id", "-p", "go"], {}),
      ).toBeNull();
    });
  });

  describe("confirmed vendor, no exact id — --continue / a bare --resume", () => {
    // The thread's own point: these commands are UNAMBIGUOUSLY Claude's
    // CLI deliberately continuing/resuming an existing session — unlike
    // the short-flag forms above, there is no value-boundary ambiguity to
    // hide a false positive in — but no exact id can be read. Leaving them
    // fully unclaimed (as before) meant `detect()`'s blanket
    // `preexistingSessions` exclusion discarded a genuine wall from one of
    // these passes purely because its transcript predates the spawn.
    it.each([
      ["--continue", ["claude", "--continue", "-p", "go"]],
      ["a bare --resume with no value", ["claude", "--resume", "-p", "go"]],
    ])(
      "confirms the vendor for %s without minting or reading an id, argv unchanged",
      (_label, argv) => {
        const prepared = prepareQuotaSpawn(argv, {});
        expect(prepared?.correlation).toEqual({
          vendor: "claude",
          sessionId: null,
        });
        expect(prepared?.argv).toEqual(argv);
      },
    );
  });

  it("still claims an ordinary non-conflicting short flag", () => {
    const prepared = prepareQuotaSpawn(["claude", "-p", "go"], {});
    expect(prepared?.correlation.vendor).toBe("claude");
  });

  it("declines rather than guesses when an attached VALUE contains a conflict letter", () => {
    // `-mclaude-opus-5` is `-m` plus a value; the `c` and `r` inside that
    // value are not flags. But `-pr` IS two flags, and nothing here can
    // tell the forms apart without knowing which short options take
    // values — undocumented vendor detail that drifts.
    //
    // So this pins the SAFE side of a genuine ambiguity, not an ideal
    // outcome: declining costs only exact correlation (detection falls
    // back to `preexistingSessions`), while claiming wrongly could append
    // `--session-id` to a command already resuming a session and break
    // every round.
    expect(
      prepareQuotaSpawn(["claude", "-mclaude-opus-5", "-p", "go"], {}),
    ).toBeNull();
  });

  it("mints a DIFFERENT id per call, so a later round cannot reuse an earlier session", () => {
    const a = prepareQuotaSpawn(["claude", "-p", "go"], {});
    const b = prepareQuotaSpawn(["claude", "-p", "go"], {});
    expect(a?.correlation.sessionId).not.toBe(b?.correlation.sessionId);
  });

  it("honours DRIVE_PR_QUOTA_NO_SPAWN_PREP=1 as a wholesale opt-out", () => {
    process.env.DRIVE_PR_QUOTA_NO_SPAWN_PREP = "1";
    expect(prepareQuotaSpawn(["claude", "-p", "go"], {})).toBeNull();
  });

  it("does not claim a `codex exec` command — that adapter mints nothing", () => {
    // Not an oversight: `codex exec` takes no caller-supplied session id,
    // so the Codex path relies on `preexistingSessions` alone.
    expect(codexAdapter.prepareSpawn).toBeUndefined();
    expect(prepareQuotaSpawn(["codex", "exec", "go"], {})).toBeNull();
  });

  it("passes the env through, only naming the pass's own session for a worker", () => {
    const prepared = prepareQuotaSpawn(["claude", "-p", "go"], {
      FOO: "bar",
    });
    expect(prepared?.env).toEqual({
      FOO: "bar",
      JIG_SESSION_ID: prepared?.correlation.sessionId ?? undefined,
    });
  });

  it("replaces a session id the driver's environment carried with the pass's own", () => {
    const prepared = prepareQuotaSpawn(["claude", "-p", "go"], {
      JIG_SESSION_ID: "stale-driver-session",
    });
    expect(prepared?.env[SESSION_VARIABLE]).toBe(
      prepared?.correlation.sessionId ?? undefined,
    );
    expect(prepared?.env[SESSION_VARIABLE]).not.toBe("stale-driver-session");
  });
});
