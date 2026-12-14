/**
 * Live `openFeed` protocol handling: retries `changes-busy` using its signed
 * retry delay, and self-heals a corrupt cursor when the hub answers
 * `invalid-cursor` by resynchronizing with no cursor.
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

const module = (path: string) => JSON.stringify(resolve(import.meta.dir, path));

interface Result {
  calls: Record<string, unknown>[];
  report: unknown;
  wakes: [string, string][];
}

function run(): Result {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-probe-live-"));
  roots.push(root);
  const entry = join(root, "entry.ts");
  writeFileSync(
    entry,
    `import { mock } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const client = ${module("../../hub/host/client.ts")};
const real = await import(client);
const fingerprint = "a".repeat(64);
const url = "http://127.0.0.1:1";
const calls = [];
mock.module(client, () => ({
  ...real,
  callHub: async (_target, call, body) => {
    if (call !== "changes") throw new Error("unexpected hub call: " + call);
    calls.push(body);
    if (calls.length === 1)
      return {
        ok: false,
        failure: {
          code: "invalid",
          protocolCode: "invalid-cursor",
          reason: "the cursor is not one this hub minted",
        },
      };
    if (calls.length === 2)
      return {
        ok: false,
        failure: {
          code: "server-fault",
          protocolCode: "changes-busy",
          retryAfterMs: 1,
          reason: "the hub could not take this call's hold",
        },
      };
    return {
      ok: true,
      value: {
        fingerprint,
        body: {
          cursor: "fresh-cursor",
          changes: [],
          resync: { code: "first-call", repositories: ["acme/web"], queues: [], targets: [] },
        },
      },
    };
  },
}));
const { writeHubCredentials } = await import(${module("../../hub/host/credentials.ts")});
const { liveHubProbe, probeHub } = await import(${module("../lib/hub-probe.ts")});
const { stateRoot } = await import(${module("../receipts.ts")});
const held = writeHubCredentials({
  host: "fictional-test-host",
  credential: "h".repeat(43),
  watchCredential: "w".repeat(43),
  expiresAt: ${currentMs() + 60_000},
  url,
  fingerprint,
}, join(stateRoot(), "hub", "credentials.json"));
if (!held.ok) throw new Error(held.failure.reason);
const dir = join(stateRoot(), "probe", "hub");
mkdirSync(dir, { recursive: true });
writeFileSync(
  join(dir, "state.json"),
  JSON.stringify({
    v: 1,
    key: JSON.stringify([url, fingerprint, "fictional-test-host"]),
    cursor: "corrupt-cursor",
    checkedAt: 0,
  }),
);
const wakes = [];
const report = await probeHub(
  {
    hub: { url, fingerprint },
    repositories: [{ path: "/work/web", stages: ["drive"] }],
  },
  true,
  {
    ...liveHubProbe,
    dir,
    slug: (path) => (path === "/work/web" ? "acme/web" : null),
    linearScopes: () => ({ ok: true, value: { entries: new Map(), dropped: [] } }),
    requestWake: (path, _reason, by) => {
      wakes.push([path, by]);
      return { ok: true, value: async () => ({ ok: true, value: "woken" }) };
    },
  },
);
console.log(JSON.stringify({ calls, report, wakes }));
`,
  );
  const result = Bun.spawnSync([process.execPath, entry], {
    cwd: root,
    env: { ...process.env, HOME: root, USERPROFILE: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()) as Result;
}

describe("hub feed live protocol recovery", () => {
  it("recovers from invalid-cursor and retries changes-busy within one probe", () => {
    const result = run();
    expect(result.calls).toHaveLength(3);
    expect(result.calls[0]?.cursor).toBe("corrupt-cursor");
    expect(result.calls[1]?.cursor).toBeUndefined();
    expect(result.calls[1]?.holdMs).toBe(0);
    expect(result.calls[2]?.cursor).toBeUndefined();
    expect(result.calls[2]?.holdMs).toBe(0);
    expect(result.wakes).toEqual([["/work/web", "probe:hub"]]);
    expect(result.report).toEqual({
      service: "hub",
      status: "probed",
      paths: ["/work/web"],
      wakes: { "/work/web": "woken" },
    });
  });
});
