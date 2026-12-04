/**
 * dispatch: an enrolled host's tick reads through the hub's world view
 * (`lib/hub-world.ts`). Over one fixture (a drive running, a drive
 * stopped, a merge and an assigned item), a tick whose hub serves which
 * repository the checkout is plans what a direct tick plans, and a tick whose hub
 * stops answering after `hello` plans the same, with only its receipt's
 * hub note to show for it. Each tick runs in a child with its own home
 * (fixtures.ts); the hub is a local server that signs its answers as a
 * real one does.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentIso, currentMs } from "../../shared/time.ts";
import {
  KEY_HEADER,
  NONCE_HEADER,
  SIGNATURE_HEADER,
  signedBody,
} from "../../hub/core/host-wire.ts";
import type { HubReadTarget } from "../lib/hub-tick.ts";
import { hubWorldView } from "../lib/hub-world.ts";
import type { WorldView } from "../lib/world-view.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  mergedPr,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import { account, dispatchState, machineFile } from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  followup_command: /followup
`;

const STAGES = ["rearm", "pickup", "followup"];

let current: World | null = null;
const recentMergeAt = currentIso();
afterEach(() => {
  current?.close();
  current = null;
});

/** PR #7's drive running, PR #8's stopped with no exit, PR #5 merged, issue #12 assigned. */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  const running = stoppedLedger(7, undefined);
  running.driver = {
    ...running.driver,
    state: "running",
    heartbeat: currentIso(),
  };
  w.setPrs("open", [openPr(7, "feature/7"), openPr(8, "feature/8")]);
  w.setComments(7, [ledgerComment(701, running)]);
  w.setComments(8, [ledgerComment(801, stoppedLedger(8, undefined))]);
  w.setPrs("merged", [mergedPr(5, "feature/5", recentMergeAt)]);
  w.setComments(5, []);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  // The checkout names the forge's repository it is, as `gh repo set-default` records it.
  const named = Bun.spawnSync(
    ["git", "-C", w.repo, "config", "remote.origin.gh-resolved", SLUG],
    { env: w.env, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(named, 0, "git config");
  return w;
}

/** What a receipt's first repository planned: each action's stage, target and reason. */
const planned = (receipt: TickReceipt | undefined) =>
  (receipt?.repos[0]?.actions ?? []).map((a) => [a.stage, a.target, a.reason]);

/** How the fake hub answers a call other than `hello`. */
type Answering = "serve" | "fail-reads";

/**
 * A hub that signs its answers: `hello` serves reads, `read` holds the
 * fixture's repository facts (its name `slug`) confirmed now (or fails, as a hub stopping
 * would), `report` acknowledges. `requests` lists the paths it was called on.
 */
function fakeHub(answering: Answering, slug = SLUG) {
  const identity = generateKeyPairSync("ed25519");
  const fingerprint = createHash("sha256")
    .update(identity.publicKey.export({ type: "spki", format: "der" }))
    .digest("hex");
  const requests: string[] = [];
  const signed = (request: Request, status: number, value: unknown) => {
    const body = JSON.stringify(value);
    const nonce = request.headers.get(NONCE_HEADER) ?? "";
    return new Response(body, {
      status,
      headers: {
        [KEY_HEADER]: identity.publicKey
          .export({ type: "spki", format: "der" })
          .toString("base64url"),
        [SIGNATURE_HEADER]: sign(
          null,
          Buffer.from(signedBody(nonce, status, body)),
          identity.privateKey,
        ).toString("base64url"),
      },
    });
  };
  const fact = (value: unknown) => ({
    value,
    version: currentMs(),
    copiedAt: currentMs(),
    confirmedAt: currentMs(),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/v1/hello")
        return signed(request, 200, {
          repositories: [SLUG],
          capabilities: ["report-v1", "read-v1"],
          knownIncarnation: false,
          acknowledgement: 0,
        });
      if (path === "/v1/read" && answering === "fail-reads")
        return signed(request, 503, {
          error: { code: "unavailable", reason: "the hub is stopping" },
        });
      if (path === "/v1/read")
        return signed(request, 200, {
          targets: [
            {
              target: "repo",
              kind: "repo",
              open: false,
              departed: false,
              copiedAt: currentMs(),
              confirmedAt: currentMs(),
              facts: {
                slug: fact(slug),
                defaultBranch: fact("main"),
              },
            },
          ],
        });
      // A report is acknowledged up to its last record.
      const page = (await request.json()) as {
        records?: { revision: number }[];
      };
      return signed(request, 200, {
        acknowledgement: page.records?.at(-1)?.revision ?? 0,
      });
    },
  });
  return { server, fingerprint, requests };
}

/** Enroll the fixture's host with `hub`: its machine file names it, its credentials are held. */
function enroll(w: World, url: string, fingerprint: string): void {
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    { hub: { url, fingerprint } },
    STAGES,
  );
  const hub = join(dispatchState(w), "hub");
  mkdirSync(hub, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(hub, "credentials.json"),
    JSON.stringify({
      schema: "hub-credentials/v1",
      host: "fictional-test-host",
      credential: "h".repeat(43),
      watchCredential: "w".repeat(43),
      expiresAt: currentMs() + 60_000,
      fingerprint,
      url,
    }),
    { mode: 0o600 },
  );
}

/** One tick of the fixture's world, as its receipt. */
async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch([
    "--followup-since",
    "2026-10-30T00:00:00Z",
    "--json",
  ]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** The plan a tick over the fixture makes with no hub. */
async function directPlan() {
  const w = fixture();
  machineFile(w, [account(w, "a", "a@example.com")], {}, STAGES);
  const receipt = await tick(w);
  w.close();
  current = null;
  return planned(receipt);
}

describe("an enrolled tick's world view", () => {
  it("plans through the hub what a direct tick plans, reading the repository's facts from it", async () => {
    const direct = await directPlan();
    expect(direct.map(([stage, target]) => `${stage} ${target}`)).toEqual([
      "pickup #12",
      "rearm PR #8",
      "followup PR #5",
    ]);
    const w = fixture();
    const hub = fakeHub("serve");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(hub.requests).toContain("/v1/read");
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.refused).toBeNull();
      expect(planned(receipt)).toEqual(direct);
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("takes which repository a checkout is from the hub's copy", async () => {
    const w = fixture();
    // The copy spells the name as the forge does; the checkout's remote spells it in lower case.
    const hub = fakeHub("serve", "Example-Org/Example-Repo");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.slug).toBe("Example-Org/Example-Repo");
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);

  it("plans the same when the hub stops answering mid-tick, and notes it on the receipt", async () => {
    const direct = await directPlan();
    const w = fixture();
    const hub = fakeHub("fail-reads");
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(hub.requests.slice(0, 2)).toEqual(["/v1/hello", "/v1/read"]);
      // A hub that failed is not asked again in the same tick: no report follows.
      expect(hub.requests).not.toContain("/v1/report");
      expect(receipt.hub?.since).toBeDefined();
      expect(receipt.hub?.code).toBeString();
      expect(planned(receipt)).toEqual(direct);
    } finally {
      await hub.server.stop(true);
    }
  }, 90_000);
});

describe("the hub's world view", () => {
  it("asks for every checkout's repository in one read", async () => {
    const calls: HubReadTarget[][] = [];
    const hub = {
      read: async (targets: readonly HubReadTarget[]) => {
        calls.push([...targets]);
        return targets.map((target) => ({
          target: "repo",
          open: false,
          confirmedAt: currentMs(),
          facts: {
            slug: { value: target.repository, confirmedAt: currentMs() },
            defaultBranch: { value: "main", confirmedAt: currentMs() },
          },
        }));
      },
    };
    const slugs: Record<string, string> = {
      "/a": "owner/a",
      "/b": "Owner/B",
      "/c": "owner/a",
    };
    const view = hubWorldView(
      {} as WorldView,
      hub,
      Object.keys(slugs),
      (path) => slugs[path] ?? null,
    );
    const [a, b] = await Promise.all([view.target("/a"), view.target("/b")]);
    expect(calls).toEqual([
      [
        { kind: "repo", repository: "owner/a" },
        { kind: "repo", repository: "owner/b" },
      ],
    ]);
    expect(a).toMatchObject({
      ok: true,
      value: { value: { slug: "owner/a" } },
    });
    expect(b).toMatchObject({
      ok: true,
      value: { value: { slug: "owner/b" } },
    });
  });
});
