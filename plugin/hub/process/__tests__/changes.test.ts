/**
 * The process adapter's change wait port, and the host listener's timeouts
 * a held `changes` call needs: a bump wakes only the calls held on its
 * partition, a held call re-checks storage on its own, the hold ends on
 * time or when the unit stops, and the host listener's connections outlast
 * the call's 60-second deadline.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../../shared/outcome.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { CHANGES_DEADLINE_MS } from "../../core/change-request.ts";
import type { UnitContext } from "../../core/unit.ts";
import { processChanges, wakingWorker } from "../changes.ts";
import { idleSeconds, startListener, unitStop } from "../listeners.ts";
import { openHubSqlite } from "../sqlite.ts";
import type { JobModule } from "../jobs.ts";
import * as bumpJobs from "./bump-jobs.ts";

const { BUMP_PARTITION } = bumpJobs;
/** The worker loads the module by its URL; this holds it to the jobs module's shape. */
const bumpModule: JobModule = bumpJobs;

const clock = { now: () => 1_800_000_000_000 };
const unit = (signal = new AbortController().signal): UnitContext => ({
  unit: "test:changes",
  signal,
  deadlineAt: clock.now() + 60_000,
});

test("a bump wakes the calls held on its partition and no other", async () => {
  const changes = processChanges({ clock }, 60_000);
  const woken: string[] = [];
  const held = ["repo:acme/one", "repo:acme/two"].map((partition) =>
    changes
      .wait(unit(), [partition], clock.now() + 30_000)
      .then((end) => woken.push(`${partition}:${end}`)),
  );
  changes.moved(["repo:acme/one"]);
  await held[0];
  expect(woken).toEqual(["repo:acme/one:moved"]);
  changes.moved(["repo:acme/two"]);
  await Promise.all(held);
  expect(woken).toEqual(["repo:acme/one:moved", "repo:acme/two:moved"]);
});

test("a held call re-checks on its own, ends at its hold, and ends when its unit stops", async () => {
  const changes = processChanges({ clock }, 20);
  expect(await changes.wait(unit(), ["directory"], clock.now() + 10_000)).toBe(
    "moved",
  );
  expect(await changes.wait(unit(), ["directory"], clock.now() + 10)).toBe(
    "elapsed",
  );
  expect(await changes.wait(unit(), ["directory"], clock.now())).toBe(
    "elapsed",
  );
  const stop = new AbortController();
  const stopped = processChanges({ clock }, 60_000).wait(
    unit(stop.signal),
    ["directory"],
    clock.now() + 30_000,
  );
  stop.abort();
  expect(await stopped).toBe("elapsed");
});

test("the host listener's connections outlast a held call's deadline", () => {
  expect(idleSeconds({})).toBe(10);
  expect(
    idleSeconds({ longCalls: { "/v1/changes": CHANGES_DEADLINE_MS } }) * 1000,
  ).toBeGreaterThan(CHANGES_DEADLINE_MS);
});

test("a client that goes away stops the unit its held call runs in", async () => {
  const stopped = Promise.withResolvers<string>();
  const reached = Promise.withResolvers<void>();
  const server = new AbortController();
  const started = startListener(
    fakePorts(),
    {
      name: "host",
      bind: { hostname: "127.0.0.1", port: 0 },
      longCalls: { "/v1/changes": CHANGES_DEADLINE_MS },
      handler: (context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => {
            stopped.resolve("aborted");
            resolve(ok({ status: 200, headers: {}, body: "{}" }));
          });
          reached.resolve();
        }),
    },
    server.signal,
  );
  if (!started.ok) throw new Error(started.failure.reason);
  const client = new AbortController();
  try {
    const call = fetch(`${started.value.address}/v1/changes`, {
      method: "POST",
      body: "{}",
      signal: client.signal,
    }).catch(() => "gone");
    // The handler is holding the call before the client goes away.
    let reachTimer: ReturnType<typeof setTimeout> | undefined;
    const unreached = new Promise<string>((resolve) => {
      reachTimer = setTimeout(() => resolve("never reached"), 5_000);
    });
    expect(
      await Promise.race([reached.promise.then(() => "held"), unreached]),
    ).toBe("held");
    clearTimeout(reachTimer);
    client.abort();
    expect(await call).toBe("gone");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("still held"), 5_000);
    });
    expect(await Promise.race([stopped.promise, late])).toBe("aborted");
    clearTimeout(timer);
  } finally {
    server.abort();
    await started.value.stop();
  }
});

test("only a long call's unit stops when its client goes away", () => {
  const spec = { longCalls: { "/v1/changes": CHANGES_DEADLINE_MS } };
  const stop = new AbortController();
  const client = new AbortController();
  // Webhook intake and every other host call keep the server's stop alone.
  expect(unitStop(spec, "/v1/report", stop.signal, client.signal)).toBe(
    stop.signal,
  );
  expect(unitStop({}, "/webhooks/github", stop.signal, client.signal)).toBe(
    stop.signal,
  );
  const held = unitStop(spec, "/v1/changes", stop.signal, client.signal);
  expect(held.aborted).toBe(false);
  client.abort();
  expect(held.aborted).toBe(true);
});

test("a bump the worker thread commits wakes the call held on its partition, well before the fallback re-check", async () => {
  const directory = mkdtempSync(join(tmpdir(), "hub-changes-"));
  const file = join(directory, "hub.sqlite");
  const opened = openHubSqlite(file);
  if (!opened.ok) throw new Error(opened.failure.reason);
  // The wiring `startHub` uses, with its own 5-second re-check.
  const { changes, runner } = wakingWorker(
    { clock },
    file,
    new URL("./bump-jobs.ts", import.meta.url).href,
    {},
  );
  try {
    const held = changes.wait(unit(), [BUMP_PARTITION], clock.now() + 30_000);
    expect(bumpModule.JOB_NAMES).toEqual(["bump"]);
    expect(await runner.run("bump", clock.now())).toEqual(ok(undefined));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("still held"), 2_000);
    });
    expect(await Promise.race([held, late])).toBe("moved");
    clearTimeout(timer);
  } finally {
    await runner.stop();
    opened.value.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
