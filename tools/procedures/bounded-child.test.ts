/** A child's output arrives as bytes, within its bound and its deadline, from the environment it was given and no other. */
import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoundedOptions, runBounded } from "./bounded-child.ts";

const PATH = process.env.PATH ?? "";
/** The state variables the test preload scopes for every child. */
const PRELOAD_STATE = [
  "JIG_STATE_DIR",
  "JIG_STATE_DIR_HOME",
  "JIG_DEFAULT_LEDGER_PATH",
  "JIG_DEFAULT_LEDGER_PATH_HOME",
  "JIG_TEST_STATE_GUARD",
  "JIG_TEST_STATE_REAL_DIR",
];
const options = (over: Partial<BoundedOptions> = {}): BoundedOptions => ({
  cwd: tmpdir(),
  env: { PATH },
  mostBytes: 1024,
  deadlineMs: 20_000,
  ...over,
});
const shell = (script: string, over: Partial<BoundedOptions> = {}) =>
  runBounded(["sh", "-c", script], options(over));

describe.skipIf(process.platform === "win32")("runBounded", () => {
  it("gives a child's bytes as they are, invalid text included", async () => {
    const got = await shell("printf 'a\\377\\000b'");
    expect(got).toEqual({
      ok: true,
      value: { bytes: Buffer.from([0x61, 0xff, 0x00, 0x62]), more: false },
    });
  });

  it("hands the child the environment given and nothing of its own", async () => {
    expect(process.env.HOME).toBeDefined();
    const got = await runBounded(
      ["env"],
      options({ env: { PATH, A: "1" }, mostBytes: 64 * 1024 }),
    );
    // The test preload adds its fixture variables and its scoped state
    // (plugin/shared/jig-home.ts) to every child a test starts.
    const given = Buffer.from(got.ok ? got.value.bytes : [])
      .toString()
      .split("\n")
      .filter(
        (line) =>
          !line.startsWith("JIG_TEST_FIXTURE_") &&
          !PRELOAD_STATE.some((name) => line.startsWith(`${name}=`)),
      );
    expect(given).toEqual([`PATH=${PATH}`, "A=1", ""]);
  });

  it("writes the input it is given", async () => {
    const got = await runBounded(["cat"], options({ input: "é\n" }));
    expect(got.ok && Buffer.from(got.value.bytes).toString()).toBe("é\n");
  });

  it("stops a child at its byte bound and says there was more", async () => {
    const got = await shell("while :; do echo endless; done", { mostBytes: 9 });
    expect(got).toEqual({
      ok: true,
      value: { bytes: Buffer.from("endless\ne"), more: true },
    });
  });

  it("stops a child at its deadline, one a grandchild outlives included", async () => {
    const started = performance.now();
    const got = await shell("printf early; sleep 30; printf late", {
      deadlineMs: 200,
    });
    expect(got).toMatchObject({
      ok: false,
      failure: { code: "child-failed", reason: "sh ran past 200 ms" },
    });
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("stops a child immediately when its signal aborts, and skips spawning if already aborted", async () => {
    const already = await shell("echo should-not-run", {
      signal: AbortSignal.abort(),
    });
    expect(already).toMatchObject({
      ok: false,
      failure: { code: "child-failed", reason: "sh was cancelled" },
    });
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => controller.abort(), 100);
    const got = await shell("printf early; exec sleep 30", {
      deadlineMs: 20_000,
      signal: controller.signal,
    });
    expect(got).toMatchObject({
      ok: false,
      failure: { code: "child-failed", reason: "sh was cancelled" },
    });
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("leaves no rejection unhandled when a stream cannot be cancelled at the deadline", async () => {
    const module = JSON.stringify(join(import.meta.dir, "bounded-child.ts"));
    const script = `
      const cancel = ReadableStreamDefaultReader.prototype.cancel;
      ReadableStreamDefaultReader.prototype.cancel = async function () {
        await cancel.call(this);
        throw new Error("cannot cancel");
      };
      const { runBounded } = await import(${module});
      const got = await runBounded(["sh", "-c", "exec sleep 30"], {
        cwd: "/", env: { PATH: process.env.PATH }, mostBytes: 9, deadlineMs: 100,
      });
      await Bun.sleep(0);
      console.log(got.failure.reason);
    `;
    const got = await runBounded(
      [process.execPath, "--no-env-file", "-e", script],
      options(),
    );
    expect(got).toMatchObject({ ok: true });
    expect(got.ok && Buffer.from(got.value.bytes).toString()).toBe(
      "sh ran past 100 ms\n",
    );
  });

  it("fails with the exit code, its error output kept for a log only", async () => {
    const got = await shell("echo partial; echo why >&2; exit 3");
    expect(got).toMatchObject({
      ok: false,
      failure: {
        code: "child-failed",
        reason: "sh exited 3",
        cause: expect.objectContaining({ message: "why" }),
      },
    });
  });

  it("is not held up by a child that fills its error output", async () => {
    const got = await shell("head -c 2000000 /dev/zero >&2; echo done");
    expect(got.ok && Buffer.from(got.value.bytes).toString()).toBe("done\n");
  });

  it("fails when the program or its directory is missing", async () => {
    for (const got of [
      await runBounded(["no-such-program"], options()),
      await runBounded(["env"], options({ cwd: "/no/such/directory" })),
    ])
      expect(got).toMatchObject({
        ok: false,
        failure: {
          code: "child-failed",
          reason: expect.stringMatching(/ could not start$/),
        },
      });
  });
});
