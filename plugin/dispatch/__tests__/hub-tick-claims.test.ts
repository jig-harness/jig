/**
 * dispatch: a tick's hub claims under `records.shared: hub`. Its `hello`
 * declares the host's free slots, and the first `hello` after the hub was
 * unreachable replays the claims its running launches hold; each tick ends
 * the grants of launches that have ended and renews the rest in one batched
 * `renew`, recorded on its receipt. Each run is a child with its own home,
 * whose hub calls are faked.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs } from "../../shared/time.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

interface Seen {
  calls: { call: string; body: Record<string, unknown> }[][];
  receipts: Record<string, unknown>[];
  claims: boolean[];
}

const module = (path: string) => JSON.stringify(resolve(import.meta.dir, path));

function run(medium: "hub" | "forge"): Seen {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-tick-claims-"));
  roots.push(root);
  const entry = join(root, "entry.ts");
  writeFileSync(
    entry,
    `import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
const client = ${module("../../hub/host/client.ts")};
const real = await import(client);
const fingerprint = "f".repeat(64);
const url = "http://127.0.0.1:1";
let mode = "up";
let calls = [];
mock.module(client, () => ({
  ...real,
  callHub: async (_target, call, body) => {
    calls.push({ call, body });
    if (mode === "down")
      return { ok: false, failure: { code: "unreachable", reason: "the hub is down" } };
    if (call === "hello")
      return { ok: true, value: { fingerprint, body: {
        knownIncarnation: true,
        acknowledgement: 0,
        repositories: ["acme/web"],
        capabilities: ["report-v1", "claims-v1"],
      } } };
    if (call === "renew")
      return { ok: true, value: { fingerprint, body: {
        leases: body.leases.map(() => ({ outcome: "renewed" })),
      } } };
    if (call === "end") return { ok: true, value: { fingerprint, body: { ended: true } } };
    throw new Error("unexpected hub call: " + call);
  },
}));
const { writeHubCredentials } = await import(${module("../../hub/host/credentials.ts")});
const { beginHubTick } = await import(${module("../lib/hub-tick.ts")});
const { hubRetryPath } = await import(${module("../lib/hub-budget-counts.ts")});
const { keepLease } = await import(${module("../../hub/host/leases.ts")});
const { stateRoot } = await import(${module("../receipts.ts")});
const { join } = await import("node:path");
const held = writeHubCredentials({
  host: "fictional-test-host",
  credential: "h".repeat(43),
  watchCredential: "w".repeat(43),
  expiresAt: ${currentMs() + 60_000},
  url,
  fingerprint,
}, join(stateRoot(), "hub", "credentials.json"));
if (!held.ok) throw new Error(held.failure.reason);
const lease = (pr, record) => keepLease(stateRoot(), {
  repository: "acme/web", stage: "drive", pr, attempt: 1, record, own: 100 + pr, at: ${currentMs()}, hub: fingerprint,
});
lease(7, "running");
lease(8, "finished");
const launches = [
  { record: { id: "running" }, state: { kind: "pending" } },
  { record: { id: "finished" }, state: { kind: "ended" } },
];
const machine = {
  hub: { url, fingerprint },
  repositories: [],
  serveDefaults: {},
  sharedRecords: ${JSON.stringify(medium)},
  pickupClaims: [],
  opensPerTick: 4,
  followupOpensPerTick: 2,
};
const seen = { calls: [], receipts: [], claims: [] };
const tick = async (next) => {
  mode = next;
  calls = [];
  const hub = await beginHubTick(machine, { launches });
  const receipt = {};
  if (next === "up") await hub.report(receipt);
  seen.calls.push(calls.filter((c) => c.call !== "report"));
  seen.receipts.push({ hubClaims: receipt.hubClaims ?? null });
  seen.claims.push(hub.claims !== undefined);
};
await tick("up");
await tick("down");
// The retry time has passed: the next tick asks the hub again.
const path = hubRetryPath(stateRoot(), fingerprint);
writeFileSync(path, JSON.stringify({ since: 1, retryAt: 0, code: "unreachable" }));
await tick("up");
console.log(JSON.stringify(seen));
`,
  );
  const result = Bun.spawnSync([process.execPath, entry], {
    cwd: root,
    env: { ...process.env, HOME: root, USERPROFILE: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()) as Seen;
}

describe("a tick's hub claims", () => {
  const seen = run("hub");

  it("declares the free slots a tick may launch in hello", () => {
    const hello = seen.calls[0]?.[0];
    expect(hello?.call).toBe("hello");
    expect(hello?.body.slots).toBe(6);
    expect(hello?.body.claims).toBeUndefined();
  });

  it("ends a finished launch's grant and renews the rest in one call", () => {
    expect(seen.calls[0]?.map((c) => c.call)).toEqual([
      "hello",
      "end",
      "renew",
    ]);
    expect(seen.calls[0]?.[1]?.body).toMatchObject({ pr: 8, attempt: 1 });
    expect(seen.calls[0]?.[2]?.body.leases).toEqual([
      { repository: "acme/web", stage: "drive", pr: 7, attempt: 1 },
    ]);
    expect(seen.receipts[0]?.hubClaims).toEqual({
      renewed: 1,
      lost: 0,
      ended: 1,
      unsettled: 0,
    });
    expect(seen.claims[0]).toBe(true);
  });

  it("serves no claims while the hub does not answer", () => {
    expect(seen.calls[1]?.map((c) => c.call)).toEqual(["hello"]);
    expect(seen.claims[1]).toBe(false);
  });

  it("replays the running launches' claims on the first hello after the outage", () => {
    const hello = seen.calls[2]?.[0];
    expect(hello?.body.claims).toEqual([
      { repository: "acme/web", stage: "drive", pr: 7, attempt: 1 },
    ]);
    expect(seen.calls[2]?.map((c) => c.call)).toEqual(["hello", "renew"]);
  });
});

describe("a tick that shares on the forge", () => {
  const seen = run("forge");

  it("declares no slots, replays nothing and renews nothing", () => {
    expect(seen.calls[0]?.map((c) => c.call)).toEqual(["hello"]);
    expect(seen.calls[0]?.[0]?.body.slots).toBeUndefined();
    expect(seen.calls[2]?.[0]?.body.claims).toBeUndefined();
    expect(seen.claims[0]).toBe(false);
  });
});
