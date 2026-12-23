import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  pickupHolder,
  pickupObservation,
  readPickupHolder,
  recordPickupHolder,
} from "../../../../packages/harness/src/shared/pickup/pickup-holder.ts";
import { fakeHarness } from "../../../../plugin/shared/__tests__/fake-harness.ts";
import { antigravitySessionReader } from "../../../../plugin/shared/agent-harness/antigravity-session.ts";
import {
  registerHarness,
  runningSession,
} from "../../../../plugin/shared/agent-harness/index.ts";
import { readFootprint } from "../../../../plugin/shared/footprint.ts";
import {
  digest,
  localWriter,
} from "../../../../plugin/shared/records/writer.ts";
import { cli } from "./claim-cli.ts";

const cases = [
  {
    harness: "claude",
    session: "session-1",
    env: { CLAUDE_CODE_SESSION_ID: "session-1" },
  },
  {
    harness: "codex",
    session: "thread-1",
    env: { CODEX_THREAD_ID: "thread-1" },
  },
  {
    harness: "opencode",
    session: "pid:123",
    env: { OPENCODE: "1", OPENCODE_PID: "123" },
  },
] satisfies Array<{
  harness: string;
  session: string | null;
  env: Record<string, string>;
}>;

test.each(cases)(
  "$harness records the holder in a claim and pickup footprint",
  async ({ harness, session, env }) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "jig-pickup-holder-")));
    const host = localWriter("tracker").host;
    const holder = { harness, session, workspace: digest(cwd) };
    try {
      const claim = await cli([], [], undefined, {
        cwd,
        env,
        committed: "",
      });
      expectSpawnExit(claim, 0);
      expect(JSON.parse(claim.stdout)).toMatchObject({ outcome: "claimed" });
      expect(claim.comments).toHaveLength(1);
      const body = String(claim.comments[0]?.body);
      expect(body).not.toContain(cwd);
      expect(readPickupHolder(body, "#5")).toMatchObject({
        writer: { host },
        at: expect.stringMatching(/Z$/),
        holder,
      });
      expect(readPickupHolder(body, "#6")).toBeNull();

      const paths = join(cwd, "paths.txt");
      writeFileSync(paths, "src/main.ts\n");
      const footprint = await cli(["In Progress"], ["factory"], undefined, {
        cwd,
        env,
        command: "write-footprint",
        args: ["--source", "pickup", "--paths", paths, "--base", "HEAD"],
      });
      expectSpawnExit(footprint, 0);
      expect(footprint.comments).toHaveLength(1);
      const marker = String(footprint.comments[0]?.body);
      expect(marker).not.toContain(cwd);
      const record = readFootprint(marker, "#5");
      expect(record).toMatchObject({
        source: "pickup",
        writer: { host },
        holder,
      });
      expect(record?.pickup).toBe(session ?? undefined);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("holder discovery uses a registered harness reader", async () => {
  const remove = registerHarness({
    ...fakeHarness,
    runningSession: (env) =>
      env.FAKE_PICKUP_SESSION ? { session: env.FAKE_PICKUP_SESSION } : null,
  });
  const root = process.cwd();
  try {
    expect(
      await pickupHolder(root, { FAKE_PICKUP_SESSION: "registered-session" }),
    ).toEqual({
      harness: fakeHarness.name,
      session: "registered-session",
      workspace: digest(root),
    });
  } finally {
    remove();
  }
});

test("an opaque reader id stays whole for the claim and footprint while the holder narrows it", async () => {
  const remove = registerHarness({
    ...fakeHarness,
    runningSession: () => ({ session: "thread/42" }),
  });
  const root = process.cwd();
  try {
    expect(await pickupObservation(root, {})).toEqual({
      holder: {
        harness: fakeHarness.name,
        session: null,
        workspace: digest(root),
      },
      session: "thread/42",
    });
  } finally {
    remove();
  }
});

test("Antigravity CLI can name its enclosing process without session variables", async () => {
  const snapshot = async () => [
    { pid: 7, ppid: 6, args: "bash -c jig", pgid: 6, start: "", stat: "S" },
    { pid: 6, ppid: 1, args: "/bin/agy", pgid: 6, start: "", stat: "S" },
  ];
  expect(
    await antigravitySessionReader.runningSession({}, snapshot, 7),
  ).toEqual({
    session: "pid:6",
  });
});

test("a terminal variable alone names no Antigravity session", async () => {
  const snapshot = async () => [
    { pid: 7, ppid: 6, args: "bash", pgid: 6, start: "", stat: "S" },
    {
      pid: 6,
      ppid: 1,
      args: "/Applications/Antigravity.app/Contents/MacOS/Electron",
      pgid: 6,
      start: "",
      stat: "S",
    },
  ];
  expect(
    await antigravitySessionReader.runningSession(
      { TERM_PROGRAM: "Antigravity" },
      snapshot,
      7,
    ),
  ).toBeNull();
});

test("discovery settles by its deadline past a reader that never answers", async () => {
  const remove = registerHarness({
    ...fakeHarness,
    runningSession: () =>
      new Promise<never>(() => {
        // Never settles.
      }),
  });
  try {
    expect(await runningSession({}, 50)).toBeNull();
  } finally {
    remove();
  }
});

test("discovery passes over a reader that throws", async () => {
  const removeThrowing = registerHarness({
    ...fakeHarness,
    name: "throwing",
    runningSession: () => {
      throw new Error("unreadable");
    },
  });
  const removeNext = registerHarness({
    ...fakeHarness,
    runningSession: () => ({ session: "next" }),
  });
  try {
    expect(await runningSession({})).toEqual({
      harness: fakeHarness.name,
      session: "next",
    });
  } finally {
    removeNext();
    removeThrowing();
  }
});

test("a key the envelope refuses leaves the claim's holder recording contained", async () => {
  const posted: string[] = [];
  await recordPickupHolder(
    { postComment: async (_key, body) => void posted.push(body) },
    "12345",
    { harness: "codex", session: null, workspace: digest(process.cwd()) },
  );
  expect(posted).toEqual([]);
});

test("failure to post a holder comment leaves the successful claim standing", async () => {
  const claimed = await cli([], [], undefined, {
    committed: "",
    env: { OPENCODE: "1" },
    failComment: true,
  });
  expectSpawnExit(claimed, 0);
  expect(JSON.parse(claimed.stdout)).toMatchObject({ outcome: "claimed" });
  expect(claimed.comments).toEqual([]);
  expect(claimed.stderr).toContain(
    "could not confirm the pickup holder comment",
  );
});
