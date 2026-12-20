import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachedSingleFileProgram,
  clearSingleFileProgramCache,
  requireFreshModule,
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
