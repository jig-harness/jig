import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryFence,
  type RecoveryResult,
  type RecoveryTail,
} from "../../packages/hub/src/recovery-log/port.ts";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  anchorRequest,
  decision,
  initialFence,
} from "./recovery-log/fixture.ts";

async function start<T>(dir: string, env: Record<string, string>) {
  const ready = Promise.withResolvers<T>();
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "--no-env-file",
      `--config=${join(dir, "bunfig.toml")}`,
      fileURLToPath(new URL("./recovery-log/fixture.ts", import.meta.url)),
    ],
    cwd: dir,
    env: {
      ...env,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH:
        process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ipc(message: { ready: T }) {
      ready.resolve(message.ready);
    },
  });
  const diagnostics = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  async function kill() {
    child.kill("SIGKILL");
    await child.exited;
    const [stdout, stderr] = await diagnostics;
    expectSpawnKilled(
      {
        exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
        stdout,
        stderr,
      },
      "recovery fixture",
    );
    expect(child.signalCode).toBe("SIGKILL");
  }
  let stopping: Promise<void> | undefined;
  const stop = () => (stopping ??= kill());
  // Startup includes a fresh process, module loading and opening the log.
  // A 5.2 s startup stall reproduces the CI timeout before IPC readiness.
  const timeout = setTimeout(
    () => ready.reject(new Error("recovery fixture startup timed out")),
    10_000,
  );
  const exited = child.exited.then(async () => {
    const [stdout, stderr] = await diagnostics;
    throw new Error(
      `recovery fixture exited before readiness: ${stdout}\n${stderr}`,
    );
  });
  try {
    return { value: await Promise.race([ready.promise, exited]), stop };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "jig-recovery-"));
  const path = join(dir, "anchor.sqlite");
  writeFileSync(join(dir, "bunfig.toml"), "");
  const children: { stop(): Promise<void> }[] = [];
  return {
    async anchor() {
      const child = await start<string>(dir, { ANCHOR_PATH: path });
      children.push(child);
      return child;
    },
    async writer(url: string, phase: "before" | "after") {
      const child = await start<string | RecoveryResult<RecoveryCheckpoint>>(
        dir,
        {
          WRITER_URL: url,
          WRITER_PHASE: phase,
        },
      );
      children.push(child);
      return child;
    },
    damage(sql: string) {
      using db = new Database(path);
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(sql);
    },
    async close() {
      try {
        const stopped = await Promise.allSettled(
          children.map((child) => child.stop()),
        );
        for (const result of stopped) {
          if (result.status === "rejected") throw result.reason;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

const tail = (
  url: string,
  localHead = EMPTY_RECOVERY_CHECKPOINT,
  fence = initialFence,
  authorityGeneration = 1,
): Promise<RecoveryResult<RecoveryTail>> =>
  anchorRequest(url, "tail", {
    ...fence,
    partition: "work",
    localHead,
    authorityGeneration,
  });

const append = (
  url: string,
  input: ReturnType<typeof decision>,
): Promise<RecoveryResult<RecoveryCheckpoint>> =>
  anchorRequest(url, "append", input);

function accepted<T>(outcome: RecoveryResult<T>): T {
  if (!outcome.ok)
    throw new Error(`expected recovery success, received ${outcome.code}`);
  return outcome.value;
}

test("kills the writer before and after append and retains acknowledged entries on restart", async () => {
  const f = fixture();
  try {
    const { value: url, stop } = await f.anchor();
    const before = await f.writer(url, "before");
    try {
      expect(before.value).toBe("before");
    } finally {
      await before.stop();
    }
    expect(accepted(await tail(url)).entries).toEqual([]);
    const after = await f.writer(url, "after");
    let head: RecoveryCheckpoint;
    try {
      expect(typeof after.value).toBe("object");
      head = accepted(after.value as RecoveryResult<RecoveryCheckpoint>);
    } finally {
      await after.stop();
    }
    await stop();
    const restarted = await f.anchor();
    const replay = accepted(await tail(restarted.value));
    expect(replay.head).toEqual(head);
    const { recoveryEpoch: _epoch, payload, ...entry } = decision("stop");
    expect(replay.entries).toEqual([
      { ...entry, ...head, payload: { ...new Uint8Array(payload) } },
    ]);
  } finally {
    await f.close();
  }
});

test("serializes competing appends and refuses stale fences and wrong prior checkpoints", async () => {
  const f = fixture();
  try {
    const { value: url } = await f.anchor();
    expect(
      await append(url, { ...decision("stale"), coordinatorFenceToken: 2 }),
    ).toEqual({
      ok: false,
      code: "stale-fence",
    });
    expect(
      await append(url, { ...decision("wrong-seq"), expectedPrevSeq: 1 }),
    ).toEqual({
      ok: false,
      code: "checkpoint-mismatch",
    });
    expect(
      await append(url, {
        ...decision("wrong-digest"),
        expectedPrevDigest: decision("wrong").payloadDigest,
      }),
    ).toEqual({
      ok: false,
      code: "checkpoint-mismatch",
    });
    expect(
      await append(url, { ...decision("wrong-payload"), payload: [0] }),
    ).toEqual({
      ok: false,
      code: "payload-digest-mismatch",
    });
    const raced = await Promise.all([
      append(url, decision("left")),
      append(url, decision("right")),
    ]);
    expect(raced.filter((result) => result.ok)).toHaveLength(1);
    expect(raced).toContainEqual({ ok: false, code: "checkpoint-mismatch" });
    const first = accepted(await tail(url));
    const [entry] = first.entries;
    expect(entry?.seq).toBe(1);
    expect(await append(url, decision(entry?.opId ?? "", first.head))).toEqual({
      ok: false,
      code: "duplicate-operation",
    });
    const second = accepted(await append(url, decision("narrow", first.head)));
    expect(accepted(await tail(url)).entries.map(({ seq }) => seq)).toEqual([
      1, 2,
    ]);
    expect(accepted(await tail(url, first.head)).head).toEqual(second);
    expect(
      accepted(await tail(url, first.head)).entries.map(({ opId }) => opId),
    ).toEqual(["narrow"]);
  } finally {
    await f.close();
  }
});

test.each([
  ["missing payload", "DELETE FROM recovery_payload", "payload-missing", 1],
  [
    "corrupt payload",
    "UPDATE recovery_payload SET bytes=X'00'",
    "payload-digest-mismatch",
    1,
  ],
  ["sequence gap", "DELETE FROM recovery_entry WHERE seq=1", "history-gap", 1],
  [
    "unsupported version",
    "UPDATE recovery_entry SET version=2 WHERE seq=2",
    "unsupported-version",
    2,
  ],
  [
    "altered decision",
    "UPDATE recovery_entry SET decided_transition='other' WHERE seq=2",
    "entry-digest-mismatch",
    2,
  ],
  [
    "unknown latest sequence",
    "DELETE FROM anchor_head",
    "unknown-head",
    undefined,
  ],
] as const)(
  "pauses recovery on %s despite a higher authority generation",
  async (_scenario, sql, code, seq) => {
    const f = fixture();
    try {
      const { value: url } = await f.anchor();
      const first = accepted(await append(url, decision("first")));
      accepted(await append(url, decision("second", first)));
      f.damage(sql);
      expect(
        await tail(url, EMPTY_RECOVERY_CHECKPOINT, initialFence, 2),
      ).toEqual({ ok: false, code, ...(seq ? { seq } : {}) });
    } finally {
      await f.close();
    }
  },
);

test("persists a newer recovery epoch independently and fences old writers and reads", async () => {
  const f = fixture();
  try {
    const { value: url, stop } = await f.anchor();
    const head = accepted(await append(url, decision("first")));
    expect(await tail(url, { ...head, seq: 2 })).toEqual({
      ok: false,
      code: "local-ahead",
      seq: 2,
    });
    expect(
      await tail(url, { ...head, digest: decision("wrong").payloadDigest }),
    ).toEqual({
      ok: false,
      code: "checkpoint-mismatch",
      seq: 1,
    });
    const next = accepted<RecoveryFence>(
      await anchorRequest(url, "fence", {
        expected: initialFence,
        advance: { authorityGeneration: 2 },
      }),
    );
    expect(next).toEqual({
      ...initialFence,
      coordinatorFenceToken: 2,
      recoveryEpoch: 1,
    });
    expect(
      await anchorRequest(url, "fence", {
        expected: initialFence,
        advance: { authorityGeneration: 2 },
      }),
    ).toEqual({
      ok: false,
      code: "stale-fence",
    });
    await stop();
    const { value: restarted } = await f.anchor();
    expect(
      accepted(await anchorRequest(restarted, "coordinator", "hub")),
    ).toEqual(next);
    expect(await append(restarted, decision("late", head))).toEqual({
      ok: false,
      code: "stale-fence",
    });
    expect(
      await append(restarted, {
        ...decision("late", head),
        coordinatorFenceToken: 2,
      }),
    ).toEqual({
      ok: false,
      code: "stale-fence",
    });
    expect(await tail(restarted)).toEqual({ ok: false, code: "stale-fence" });
    expect(
      accepted(await tail(restarted, EMPTY_RECOVERY_CHECKPOINT, next)).head,
    ).toEqual(head);
    const reconciled = accepted<RecoveryFence>(
      await anchorRequest(restarted, "fence", {
        expected: next,
        advance: "reconcile",
      }),
    );
    expect(reconciled).toEqual({ ...next, coordinatorFenceToken: 3 });
    expect(
      accepted(
        await append(restarted, {
          ...decision("resumed", head),
          ...reconciled,
        }),
      ).seq,
    ).toBe(2);
  } finally {
    await f.close();
  }
}, 25_000);
