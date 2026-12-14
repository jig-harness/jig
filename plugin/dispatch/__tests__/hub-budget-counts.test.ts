/**
 * dispatch: the hub's count of the hosts that share each service's budget.
 * A tick's `hello` sends nothing derived from a credential; the count its
 * answer gives is kept on the host, applied while the hub does not answer
 * (the tick's and the change probe's shares are divided by it), and dropped
 * when a hub answers without one. Each run is a child with its own home,
 * whose hub calls are faked.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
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

const TOKEN = "ghp_fallbackcountsecret0000000000000000";
const LINEAR = "lin_api_fallbackcountsecret";

/** What the child saw: each `hello` body, and the counts in force after each step. */
interface Seen {
  bodies: Record<string, unknown>[];
  steps: Record<string, unknown>;
}

const module = (path: string) => JSON.stringify(resolve(import.meta.dir, path));

function run(): Seen {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-budget-counts-"));
  roots.push(root);
  const entry = join(root, "entry.ts");
  writeFileSync(
    entry,
    `import { mock } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
const client = ${module("../../hub/host/client.ts")};
const real = await import(client);
const fingerprint = "f".repeat(64);
const url = "http://127.0.0.1:1";
let mode = "count";
const bodies = [];
mock.module(client, () => ({
  ...real,
  callHub: async (_target, call, body) => {
    if (call === "changes")
      return { ok: false, failure: { code: "unreachable", reason: "the hub is down" } };
    if (call !== "hello") throw new Error("unexpected hub call: " + call);
    bodies.push(body);
    if (mode === "down")
      return { ok: false, failure: { code: "unreachable", reason: "the hub is down" } };
    return { ok: true, value: { fingerprint, body: {
      knownIncarnation: true,
      acknowledgement: 0,
      repositories: [],
      capabilities: ["report-v1", "budget-counts-v1"],
      ...(mode === "count" ? { budgets: {
        forge: { hosts: 2, scopes: [{ scope: "acme", hosts: 2 }] },
        tracker: { hosts: 3, scopes: [{ scope: "ENG", hosts: 1 }] },
      } } : {}),
    } } };
  },
}));
const { writeHubCredentials } = await import(${module("../../hub/host/credentials.ts")});
const { beginHubTick } = await import(${module("../lib/hub-tick.ts")});
const { useFallbackCountsFor, hubRetryPath } = await import(${module("../lib/hub-budget-counts.ts")});
const { probeMain } = await import(${module("../probe-command.ts")});
const { currentFallbackCounts, setFallbackCounts } = await import(${module("../../shared/outbound/fallback-share.ts")});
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
const machine = { hub: { url, fingerprint }, repositories: [], serveDefaults: { ENG: {} } };
const steps = {};
const step = async (name, next) => {
  mode = next;
  await beginHubTick(machine);
  steps[name] = currentFallbackCounts();
};
await step("answered", "count");
// Before any tick sees the hub go down (no hub-retry file yet), the change
// probe itself discovers the outage and immediately divides its fallback share.
const repo = join(process.cwd(), "repo");
let fallbackDuringProbe = "not-called";
const realLog = console.log;
console.log = () => undefined;
try {
  await probeMain(
    { apply: true, json: true },
    {
      ...machine,
      changeProbe: true,
      repositories: [{ path: repo, stages: ["drive"] }],
    },
    {
      dir: join(process.cwd(), "probe-state"),
      forge: {
        slug: async () => ({ ok: true, value: "acme/web" }),
        async search() {
          fallbackDuringProbe = currentFallbackCounts();
          return {
            ok: true,
            value: {
              changed: [],
              open: [],
              unseen: [],
              calls: 1,
              cost: 1,
              remaining: 4999,
            },
          };
        },
      },
      wake: async () => ({ ok: true, value: "woken" }),
    },
  );
} finally {
  console.log = realLog;
}
steps.probeFirstOutage = fallbackDuringProbe;
await step("down", "down");
setFallbackCounts(null);
useFallbackCountsFor(machine);
steps.probeWhileDown = currentFallbackCounts();
useFallbackCountsFor(null);
steps.probeWithoutHub = currentFallbackCounts();
// The hub answers again, from a release that does not count hosts.
rmSync(hubRetryPath(stateRoot(), fingerprint), { force: true });
await step("olderHub", "none");
useFallbackCountsFor(machine);
steps.probeWhileAnswering = currentFallbackCounts();
await step("downAfterOlderHub", "down");
console.log(JSON.stringify({ bodies, steps }));
`,
  );
  const result = Bun.spawnSync([process.execPath, entry], {
    cwd: root,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      GH_TOKEN: TOKEN,
      LINEAR_API_KEY: LINEAR,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout.toString()) as Seen;
}

describe("the hosts that share a budget", () => {
  const seen = run();

  it("sends no credential-derived value in hello", () => {
    expect(seen.bodies.length).toBeGreaterThan(0);
    for (const body of seen.bodies) {
      expect(Object.keys(body).sort()).toEqual([
        "capabilities",
        "incarnation",
        "queues",
        "releaseAt",
        "repositories",
        "version",
      ]);
      const wire = JSON.stringify(body);
      for (const secret of [TOKEN, LINEAR]) {
        expect(wire).not.toContain(secret);
        const hash = createHash("sha256").update(secret).digest("hex");
        expect(wire).not.toContain(hash.slice(0, 16));
      }
    }
  });

  it("reads with the whole share while the hub answers", () => {
    expect(seen.steps.answered).toBeNull();
    expect(seen.steps.probeWhileAnswering).toBeNull();
  });

  it("divides by the last count while the hub does not answer, the probe too", () => {
    expect(seen.steps.probeFirstOutage).toEqual({ forge: 2, tracker: 3 });
    expect(seen.steps.down).toEqual({ forge: 2, tracker: 3 });
    expect(seen.steps.probeWhileDown).toEqual({ forge: 2, tracker: 3 });
    expect(seen.steps.probeWithoutHub).toBeNull();
  });

  it("drops the count when a hub answers without one", () => {
    expect(seen.steps.olderHub).toBeNull();
    expect(seen.steps.downAfterOlderHub).toBeNull();
  });
});
