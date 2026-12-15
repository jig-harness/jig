/**
 * The environment a stage starts in: the launch it runs under, and the
 * session its launch record minted for it — never one inherited from the
 * process that starts the stage, and never a placeholder for a launch that
 * minted none.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { SESSION_VARIABLE } from "../../shared/launched-session.ts";
import { closeLaunch, openLaunch } from "../lib/provider-held.ts";
import { buildStageEnv } from "../lib/stage-env.ts";
import { launchRecord } from "./launch-record-fixture.ts";

const ID = "20261106T080000Z-abcdef12";
const STAGE_ENV = new URL("../lib/stage-env.ts", import.meta.url).href;
const PROVIDER_HELD = new URL("../lib/provider-held.ts", import.meta.url).href;
const RECORDS = new URL("./launch-record-fixture.ts", import.meta.url).href;

afterEach(() => {
  closeLaunch();
});

/** The session each of `buildStageEnv`'s answers carries, built in a child. */
function sessionsFromChild(
  environment: Record<string, string>,
): Record<string, string | null> {
  const program = `import { buildStageEnv } from ${JSON.stringify(STAGE_ENV)};
import { launchRecord } from ${JSON.stringify(RECORDS)};
import { openLaunch } from ${JSON.stringify(PROVIDER_HELD)};
openLaunch(${JSON.stringify(ID)}, []);
const answers = {};
for (const [key, sessionId] of Object.entries(${JSON.stringify({ minted: "minted-session-1", none: null, blank: "  " })}))
  answers[key] = buildStageEnv(${JSON.stringify(ID)}, launchRecord(${JSON.stringify(ID)}, { sessionId }))[${JSON.stringify(SESSION_VARIABLE)}] ?? null;
process.stdout.write(JSON.stringify(answers));`;
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    env: { ...process.env, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(child, 0);
  return JSON.parse(child.stdout.toString()) as Record<string, string | null>;
}

describe("buildStageEnv", () => {
  test("sets the session its launch record minted, beside the launch it runs under", () => {
    openLaunch(ID, []);
    const env = buildStageEnv(
      ID,
      launchRecord(ID, { sessionId: "minted-session-1" }),
    );
    expect(env[SESSION_VARIABLE]).toBe("minted-session-1");
    expect(env.JIG_LAUNCH).toBe(ID);
  });

  test("sets no session for a launch record that minted none, or only a blank one", () => {
    openLaunch(ID, []);
    for (const over of [{}, { sessionId: null }, { sessionId: "   " }]) {
      const env = buildStageEnv(ID, launchRecord(ID, over));
      expect(Object.hasOwn(env, SESSION_VARIABLE)).toBe(false);
      expect(env.JIG_LAUNCH).toBe(ID);
    }
  });

  test("clears the session an outer launch left in the environment the stage starts from", () => {
    const answers = sessionsFromChild({ [SESSION_VARIABLE]: "outer-session" });
    expect(answers.minted).toBe("minted-session-1");
    expect(answers.none).toBeNull();
    expect(answers.blank).toBeNull();
  });

  test("clears a stale harness session id the outer process left, beside the one the record minted", () => {
    // A stale harness id outranks `JIG_SESSION_ID` in the worker's parent
    // ladder, so one that survives the stage boundary would attribute the
    // stage's workers to the outer session.
    const program = `import { buildStageEnv } from ${JSON.stringify(STAGE_ENV)};
import { launchRecord } from ${JSON.stringify(RECORDS)};
import { openLaunch } from ${JSON.stringify(PROVIDER_HELD)};
openLaunch(${JSON.stringify(ID)}, []);
const env = buildStageEnv(${JSON.stringify(ID)}, launchRecord(${JSON.stringify(ID)}, { sessionId: "minted-session-1" }));
process.stdout.write(JSON.stringify([
  env.CLAUDE_CODE_SESSION_ID ?? null,
  env.CODEX_THREAD_ID ?? null,
  env[${JSON.stringify(SESSION_VARIABLE)}] ?? null,
]));`;
    const child = Bun.spawnSync([process.execPath, "-e", program], {
      env: {
        ...process.env,
        CLAUDE_CODE_SESSION_ID: "outer-claude-session",
        CODEX_THREAD_ID: "outer-codex-thread",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(child, 0);
    expect(JSON.parse(child.stdout.toString())).toEqual([
      null,
      null,
      "minted-session-1",
    ]);
  });
});
