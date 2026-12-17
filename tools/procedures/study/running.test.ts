/** What holds a study's attempts while one process changes them, and keeps a run from starting beside it. */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ok } from "../../../plugin/shared/outcome.ts";
import { openExample } from "../store/test-data.ts";
import type { Store } from "../store/store.ts";
import { testHost, type TestHost } from "../test-host.ts";
import { asTheErase, asTheRun, notRunning } from "./running.ts";

let host: TestHost;
let store: Store;
let directory: string;

beforeEach(() => {
  host = testHost();
  store = openExample();
  directory = join(host.dir, "procedures", "study");
  mkdirSync(directory, { recursive: true });
});
afterEach(() => host.cleanup());

describe("the study's marker", () => {
  test("is held while an erase copies and removes, and no run starts meanwhile", async () => {
    let blocked: unknown;
    let second: Promise<unknown> | undefined;
    const erased = asTheErase({ store, directory }, () => {
      blocked = notRunning(directory);
      second = asTheRun({ store, directory }, async () => ok("ran"));
      return ok(7);
    });
    expect(erased).toEqual({ ok: true, value: 7 });
    expect(blocked).toMatchObject({ ok: false, failure: { code: "running" } });
    expect(await second).toMatchObject({
      ok: false,
      failure: { code: "running" },
    });
    expect(existsSync(join(directory, "running.json"))).toBe(false);
  });

  test("keeps an erase from running while another process holds it", async () => {
    const running = await asTheRun({ store, directory }, async () => {
      const erased = asTheErase({ store, directory }, () => ok(1));
      expect(erased).toMatchObject({ ok: false, failure: { code: "running" } });
      return ok(2);
    });
    expect(running).toEqual({ ok: true, value: 2 });
  });

  test("is removed when the work fails, and the failure is returned", () => {
    const erased = asTheErase({ store, directory }, () => ({
      ok: false as const,
      failure: { code: "unrecorded", reason: "no store" },
    }));
    expect(erased).toMatchObject({
      ok: false,
      failure: { code: "unrecorded" },
    });
    expect(existsSync(join(directory, "running.json"))).toBe(false);
  });
});
