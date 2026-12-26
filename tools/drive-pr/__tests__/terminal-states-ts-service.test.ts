import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API, type CreateSnapshotParams } from "typescript/async";
import { TEST_ARGS } from "../../../scripts/test.ts";
import {
  buildWithinDeadlineRetrying,
  cachedSingleFileProgram,
  clearSingleFileProgramCache,
  closeTypeScriptService,
  createSingleFileProgram,
  PROGRAM_BUILD_BUDGET_MS,
  ProgramBuildTimeout,
  requireFreshModule,
  withProgramBuildBudget,
  withinProgramBuildDeadline,
} from "./terminal-states-ts-service.ts";

afterEach(clearSingleFileProgramCache);

describe("cachedSingleFileProgram", () => {
  test("memoizes identical (basename, source) builds across calls", async () => {
    let builds = 0;
    const first = await cachedSingleFileProgram(
      "/a/drive.ts",
      "export const X = 1;\n",
      async () => ({ id: ++builds }),
    );
    const second = await cachedSingleFileProgram(
      "/b/drive.ts",
      "export const X = 1;\n",
      async () => ({ id: ++builds }),
    );
    expect(builds).toBe(1);
    expect(second).toBe(first);
  });

  test("rebuilds when source or basename changes and after cache clear", async () => {
    let builds = 0;
    const build = async () => ({ id: ++builds });

    const a = await cachedSingleFileProgram(
      "/a/drive.ts",
      "const x = 1;",
      build,
    );
    const b = await cachedSingleFileProgram(
      "/a/drive.ts",
      "const x = 2;",
      build,
    );
    const c = await cachedSingleFileProgram(
      "/a/lease.ts",
      "const x = 1;",
      build,
    );
    expect([a.id, b.id, c.id]).toEqual([1, 2, 3]);

    clearSingleFileProgramCache();
    const afterClear = await cachedSingleFileProgram(
      "/a/drive.ts",
      "const x = 1;",
      build,
    );
    expect(afterClear.id).toBe(4);
  });

  test("evicts rejected builds so a subsequent call retries", async () => {
    let attempts = 0;
    await expect(
      cachedSingleFileProgram("/a/broken.ts", "const x = 1;", async () => {
        attempts += 1;
        throw new Error("transient failure");
      }),
    ).rejects.toThrow("transient failure");

    const recovered = await cachedSingleFileProgram(
      "/a/broken.ts",
      "const x = 1;",
      async () => {
        attempts += 1;
        return { ok: true };
      },
    );
    expect(attempts).toBe(2);
    expect(recovered).toEqual({ ok: true });
  });

  test("rejects a build that outlives its deadline", async () => {
    await expect(
      withinProgramBuildDeadline(
        new Promise<never>(() => {
          // Intentionally never settles: the deadline owns completion.
        }),
        1,
      ),
    ).rejects.toThrow("TypeScript program build timed out after 1ms");
  });
});

describe("program build budget", () => {
  test("leaves time for the rest of the test after the build budget", () => {
    const testTimeoutMs = Number(TEST_ARGS[TEST_ARGS.indexOf("--timeout") + 1]);
    expect(PROGRAM_BUILD_BUDGET_MS).toBeLessThan(testTimeoutMs);
  });

  test("expires a queued build while its predecessor is still active", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const createSnapshot: (
      this: API,
      params: CreateSnapshotParams,
    ) => ReturnType<API["createSnapshot"]> = API.prototype.createSnapshot;
    const snapshots = spyOn(
      API.prototype,
      "createSnapshot",
    ).mockImplementationOnce(async function (
      this: API,
      params: CreateSnapshotParams = {},
    ) {
      entered.resolve();
      await release.promise;
      return createSnapshot.call(this, params);
    });
    const active = createSingleFileProgram("active.ts", "export {};");
    try {
      await Promise.race([entered.promise, active]);
      const queued = withProgramBuildBudget(
        () => createSingleFileProgram("queued.ts", "export {};"),
        10,
      )();
      const cached = withProgramBuildBudget(
        () => createSingleFileProgram("active.ts", "export {};"),
        10,
      )();
      await Promise.all(
        [queued, cached].map((program) =>
          expect(withinProgramBuildDeadline(program, 1_000)).rejects.toThrow(
            "TypeScript program build budget exhausted",
          ),
        ),
      );
      release.resolve();
      await active;
      await closeTypeScriptService();
      // Only the active program reached the server.
      expect(snapshots).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      snapshots.mockRestore();
      await closeTypeScriptService();
    }
  });

  test("shares one budget across sequential builds", async () => {
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const snapshots = spyOn(API.prototype, "createSnapshot");
    try {
      await withProgramBuildBudget(async () => {
        await createSingleFileProgram("first.ts", "export {};");
        now = PROGRAM_BUILD_BUDGET_MS;
        await expect(
          createSingleFileProgram("second.ts", "export {};"),
        ).rejects.toThrow("TypeScript program build budget exhausted");
      })();
      await closeTypeScriptService();
      expect(snapshots).toHaveBeenCalledTimes(1);
    } finally {
      snapshots.mockRestore();
      clock.mockRestore();
      await closeTypeScriptService();
    }
  });
});

describe("buildWithinDeadlineRetrying", () => {
  const never = (): Promise<never> =>
    new Promise<never>(() => {
      // Intentionally never settles: the deadline owns completion.
    });

  test("abandons a server that outlives the deadline and succeeds on a fresh attempt", async () => {
    let attempts = 0;
    let abandoned = 0;
    const result = await buildWithinDeadlineRetrying(
      () => (++attempts === 1 ? never() : Promise.resolve({ ok: true })),
      () => {
        abandoned += 1;
      },
      1,
      2,
    );
    expect(result).toEqual({ ok: true });
    expect([attempts, abandoned]).toEqual([2, 1]);
  });

  test("gives up after the last attempt times out", async () => {
    let attempts = 0;
    let abandoned = 0;
    const outcome = buildWithinDeadlineRetrying(
      () => {
        attempts += 1;
        return never();
      },
      () => {
        abandoned += 1;
      },
      1,
      2,
    );
    await expect(outcome).rejects.toBeInstanceOf(ProgramBuildTimeout);
    expect([attempts, abandoned]).toEqual([2, 2]);
  });

  test("does not retry a build that fails for another reason", async () => {
    let attempts = 0;
    let abandoned = 0;
    await expect(
      buildWithinDeadlineRetrying(
        async () => {
          attempts += 1;
          throw new Error("not a timeout");
        },
        () => {
          abandoned += 1;
        },
        1_000,
        2,
      ),
    ).rejects.toThrow("not a timeout");
    expect([attempts, abandoned]).toEqual([1, 0]);
  });
});

describe("requireFreshModule", () => {
  test("reloads a rewritten module at the same path instead of returning stale exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "terminal-states-fresh-mod-"));
    try {
      const modPath = join(dir, "fixture.ts");
      writeFileSync(modPath, "export const VALUE = 1;\n");
      expect(requireFreshModule(modPath).VALUE).toBe(1);

      writeFileSync(modPath, "export const VALUE = 2;\n");
      expect(requireFreshModule(modPath).VALUE).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("propagates module resolution errors for missing paths", () => {
    expect(() =>
      requireFreshModule("/nonexistent-terminal-states-fixture-path.ts"),
    ).toThrow();
  });
});
