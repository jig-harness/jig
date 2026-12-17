import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { LEASE_MS, DRAIN_MS } from "../../hub/core/claim-operations.ts";
import {
  generateIdentity,
  openIdentity,
  randomToken,
} from "../../hub/core/host-crypto.ts";
import {
  NONCE_HEADER,
  OWNER_LEASES_CAPABILITY,
} from "../../hub/core/host-wire.ts";
import { writeHubCredentials } from "../../hub/host/credentials.ts";
import { currentMs } from "../../shared/time.ts";
import {
  world,
  type World,
  BASE_SHA,
  HEAD_SHA,
  openPr,
  stoppedLedger,
  ledgerComment,
  checkoutOn,
  labeled,
} from "./fixtures.ts";
import { cloneId } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { cloneKey } from "../../skills/drive-pr/scripts/lib/state/clone-key.ts";
import { worktreePathKey } from "../../skills/drive-pr/scripts/lib/state/actor.ts";
import { factsOf } from "../lib/actions/drive-hold.ts";
import {
  account,
  earlierRecord,
  machineFile,
  dispatchState,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";
import { redriveAnnouncement } from "../lib/steward-recovery.ts";
import { stateDb } from "../lib/state.ts";
import type { TickReceipt } from "../receipts.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import {
  stewardRecords,
  keepStewardRun,
  submitStewardRecords,
  readStewardDigest,
} from "../lib/steward.ts";

let current: World | null = null;
afterEach(() => {
  if (current) writeFileSync(join(current.dir, "claude-exit"), "");
  current?.close();
  current = null;
});
function fixture(owner = true) {
  const w = world();
  current = w;
  w.setConfig(
    "issue_tracker:\n  adapter: github\ndispatch:\n  identity: factory-bot\n",
  );
  withOrigin(w);
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    { steward: { enabled: true, every: "20m" } },
    ["steward"],
    { owner },
  );
  // A drive stopped for a person: a re-arm could resolve it, so it is in the judgment backlog.
  stopped(w, [7]);
  return w;
}
function stopped(w: World, prs: number[]) {
  w.setPrs(
    "open",
    prs.map((n) => openPr(n, `feature/stopped-${n}`)),
  );
  for (const n of prs)
    w.setComments(n, [ledgerComment(n * 100 + 1, stoppedLedger(n, 2))]);
}
async function tick(w: World) {
  const r = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}
describe("steward tick integration", () => {
  test("an enrolled steward's wrapper receives the owner effect deadline", async () => {
    const w = fixture();
    const identity = await openIdentity(await generateIdentity());
    const host = "a".repeat(32);
    const repository = "example-org/example-repo";
    expectSpawnExit(
      Bun.spawnSync(
        [
          "git",
          "-C",
          w.repo,
          "config",
          "remote.origin.gh-resolved",
          repository,
        ],
        { env: w.env },
      ),
      0,
    );
    let hellos = 0;
    let renewals = 0;
    const hub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/v1/hello") hellos += 1;
        if (path === "/v1/renew") renewals += 1;
        const at = currentMs();
        const reply = await identity.signAnswer(
          request.headers.get(NONCE_HEADER) ?? "",
          {
            status: 200,
            headers: {},
            body: JSON.stringify({
              knownIncarnation: true,
              acknowledgement: 0,
              repositories: [repository],
              capabilities: [OWNER_LEASES_CAPABILITY],
              ownerAt: at,
              ownerLeases: [
                {
                  repository,
                  owner: host,
                  leaseUntil: at + LEASE_MS,
                  drainMs: DRAIN_MS,
                  status: "leased",
                },
              ],
            }),
          },
        );
        return new Response(reply.body, {
          status: reply.status,
          headers: reply.headers,
        });
      },
    });
    try {
      const root = dispatchState(w);
      expect(
        writeHubCredentials(
          {
            host,
            credential: randomToken(),
            watchCredential: randomToken(),
            url: hub.url.origin,
            fingerprint: identity.fingerprint,
            expiresAt: currentMs() + LEASE_MS,
          },
          join(root, "hub", "credentials.json"),
        ).ok,
      ).toBe(true);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.launches).toMatchObject([
        { action: "steward", outcome: "launched" },
      ]);
      expect(hellos).toBe(1);
      expect(renewals).toBe(0);
      const row = stateDb(root)
        .query("SELECT record FROM launches WHERE action = 'steward'")
        .get() as { record: string };
      expect(JSON.parse(row.record).passTimeoutSec).toBe(30);
    } finally {
      await hub.stop(true);
    }
  }, 60_000);
  test("owner schedules a standard-tier pass under a 15 minute deadline, and an unchanged backlog never schedules another", async () => {
    const w = fixture();
    const first = await tick(w);
    expect(first.repos[0]?.launches).toMatchObject([
      { action: "steward", outcome: "launched" },
    ]);
    expect(first.repos[0]?.steward?.trigger).toBe("started");
    const db = stateDb(dispatchState(w));
    const row = db
      .query("SELECT id, record FROM launches WHERE action = 'steward'")
      .get() as { id: string; record: string };
    expect(JSON.parse(row.record)).toMatchObject({
      action: "steward",
      passTimeoutSec: 900,
      model: "sonnet",
      headless: true,
    });
    // End the stored reservation so this assertion exercises the judged backlog, not the live-slot guard.
    db.query("UPDATE launches SET exit = ?, result = 'done' WHERE id = ?").run(
      JSON.stringify({ at: new Date().toISOString(), code: 0, signal: null }),
      row.id,
    );
    db.query(
      "UPDATE steward_runs SET at_ms = at_ms - 1200001, submitted = 1",
    ).run();
    const next = await tick(w);
    expect(
      next.repos[0]?.launches.filter((r) => r.action === "steward"),
    ).toEqual([]);
    expect(next.repos[0]?.steward?.trigger).toBe("judged");
    expect(db.query("SELECT COUNT(*) AS n FROM steward_runs").get()).toEqual({
      n: 1,
    });
  }, 60_000);
  test("a repository's steward stage cell chooses its model, and a routing section that does not read holds the launch with the reason", async () => {
    const base =
      "issue_tracker:\n  adapter: github\ndispatch:\n  identity: factory-bot\n";
    const w = fixture();
    w.setConfig(
      `${base}routing:\n  stages:\n    steward:\n      models:\n        claude-code:\n          standard: opus\n`,
    );
    const staged = await tick(w);
    expect(staged.repos[0]?.launches).toMatchObject([
      { action: "steward", outcome: "launched" },
    ]);
    const row = stateDb(dispatchState(w))
      .query("SELECT record FROM launches WHERE action = 'steward'")
      .get() as { record: string };
    expect(JSON.parse(row.record)).toMatchObject({ model: "opus" });
    writeFileSync(join(w.dir, "claude-exit"), "");
    w.close();

    const broken = fixture();
    broken.setConfig(
      `${base}routing:\n  stages:\n    steward:\n      models: null\n`,
    );
    const held = await tick(broken);
    expect(held.repos[0]?.launches).toMatchObject([
      { action: "steward", outcome: "waits" },
    ]);
    expect(held.repos[0]?.launches[0]?.detail).toContain(
      "routing.stages.steward.models is null",
    );
    expect(held.repos[0]?.steward?.status).toContain(
      "routing.stages.steward.models is null",
    );
  }, 60_000);
  test("a new backlog member starts a pass in the same tick, and the hourly budget refuses a fourth", async () => {
    const w = fixture();
    const db = stateDb(dispatchState(w));
    const endSteward = () => {
      db.query(
        "UPDATE launches SET exit = ?, result = 'done' WHERE action = 'steward' AND exit IS NULL",
      ).run(
        JSON.stringify({ at: new Date().toISOString(), code: 0, signal: null }),
      );
      db.query("UPDATE steward_runs SET submitted = 1").run();
    };
    const stewardLaunches = (receipt: TickReceipt) =>
      receipt.repos[0]?.launches.filter((r) => r.action === "steward");
    for (const prs of [[7], [7, 8], [7, 8, 9]]) {
      stopped(w, prs);
      const receipt = await tick(w);
      expect(stewardLaunches(receipt)).toMatchObject([{ outcome: "launched" }]);
      endSteward();
      expect(stewardLaunches(await tick(w))).toEqual([]);
    }
    stopped(w, [7, 8, 9, 10]);
    const fourth = await tick(w);
    expect(stewardLaunches(fourth)).toEqual([]);
    expect(fourth.repos[0]?.steward).toEqual({
      status: "the host's hourly steward budget is spent",
      trigger: "budget",
    });
    expect(db.query("SELECT COUNT(*) AS n FROM steward_runs").get()).toEqual({
      n: 3,
    });
  }, 60_000);
  test("an empty backlog starts no pass, and the dashboard says why", async () => {
    const w = fixture();
    w.setPrs("open", []);
    const receipt = await tick(w);
    expect(receipt.repos[0]?.launches).toEqual([]);
    expect(receipt.repos[0]?.steward).toEqual({
      status: "the judgment backlog is empty",
      trigger: "empty",
    });
    const row = stateDb(dispatchState(w))
      .query("SELECT line FROM tick_line WHERE id = 1")
      .get() as { line: string };
    const line = JSON.parse(row.line) as LineSnapshot;
    expect(line.repos[0]?.notes).toContain(
      "steward not started: the judgment backlog is empty",
    );
  }, 60_000);
  test("a non-owner host never starts a steward or stores a digest", async () => {
    const w = fixture(false);
    const receipt = await tick(w);
    expect(receipt.repos[0]?.launches).toEqual([]);
    expect(
      stateDb(dispatchState(w))
        .query("SELECT COUNT(*) AS n FROM steward_runs")
        .get(),
    ).toEqual({ n: 0 });
  }, 60_000);
  test("records submitted by a pass wait until a later tick, and a forged human-stop rearm is consumed without launching", async () => {
    const w = fixture();
    await tick(w);
    const root = dispatchState(w);
    const db = stateDb(root);
    const row = db.query("SELECT id FROM steward_runs LIMIT 1").get() as {
      id: string;
    };
    w.setPrs("open", [openPr(7, "feature/stopped")]);
    w.setComments(7, [ledgerComment(701, stoppedLedger(7, 18))]);
    expect(
      submitStewardRecords(
        row.id,
        [
          {
            kind: "rearm",
            target: "PR #7",
            facts: "generation 1",
            class: "transient",
            reason: "timed out",
          },
        ],
        root,
      ),
    ).toEqual({ ok: true, value: "submitted" });
    expect(stewardRecords("example-org/example-repo", root)[0]?.applied).toBe(
      false,
    );
    const receipt = await tick(w);
    expect(stewardRecords("example-org/example-repo", root)[0]?.applied).toBe(
      true,
    );
    const refusal = "the drive is no longer eligible for steward rearm";
    expect(
      stewardRecords("example-org/example-repo", root)[0]?.refusal,
    ).toMatchObject({ reason: refusal });
    expect(receipt.repos[0]?.unplaced).toContainEqual(
      expect.objectContaining({ reason: refusal }),
    );
    expect(receipt.repos[0]?.launches.some((r) => r.action === "rearm")).toBe(
      false,
    );
  }, 60_000);
  for (const [condition, refusal] of [
    ["outside", "the steward record names a target outside its own digest"],
    ["absent", "the drive is absent from the current observation"],
    ["ineligible", "the drive is no longer eligible for steward rearm"],
    ["changed", "the drive facts changed since the proposal"],
  ] as const) {
    test(`rearm refused for ${condition} facts is recorded and shown while those facts hold`, async () => {
      const w = fixture();
      await tick(w);
      const root = dispatchState(w);
      const db = stateDb(root);
      const row = db.query("SELECT id FROM steward_runs LIMIT 1").get() as {
        id: string;
      };
      const digest = readStewardDigest(row.id, root);
      if (!digest.ok) throw new Error(digest.failure.reason);
      const pr = digest.value.drives[0];
      if (!pr) throw new Error("expected a drive in the steward digest");
      const proposal = {
        kind: "rearm",
        target: condition === "outside" ? "PR #8" : "PR #7",
        facts: condition === "changed" ? "generation 1" : factsOf(pr),
        class: "transient",
        reason: "timed out",
      };
      if (condition === "outside") stopped(w, [7, 8]);
      if (condition === "absent") w.setPrs("open", []);
      if (condition === "ineligible")
        w.setComments(7, [ledgerComment(701, stoppedLedger(7, 18))]);

      expect(submitStewardRecords(row.id, [proposal], root)).toMatchObject({
        ok: true,
      });
      db.query("UPDATE launches SET exit = ? WHERE id = ?").run(
        JSON.stringify({ at: new Date().toISOString(), code: 0, signal: null }),
        row.id,
      );
      db.query("UPDATE steward_runs SET at_ms = at_ms - 1200001").run();
      const receipt = await tick(w);
      const [kept] = stewardRecords(digest.value.repo, root);
      expect(kept?.refusal).toMatchObject({
        reason: refusal,
        facts: expect.any(String),
      });
      expect(receipt.repos[0]?.unplaced).toContainEqual(
        expect.objectContaining({ reason: refusal }),
      );
      const next = db
        .query("SELECT id FROM steward_runs WHERE id != ?")
        .get(row.id) as { id: string };
      expect(readStewardDigest(next.id, root)).toMatchObject({
        ok: true,
        value: {
          refused: [{ kind: "rearm", target: proposal.target, refusal }],
        },
      });
      expect(submitStewardRecords(next.id, [proposal], root)).toMatchObject({
        ok: true,
      });
      expect(stewardRecords(digest.value.repo, root)).toHaveLength(
        condition === "outside" ? 2 : 1,
      );

      if (condition === "outside") return;

      // A pass with a digest made before the verdict can still submit a duplicate.
      keepStewardRun("earlier-digest", digest.value, Date.now(), root);
      expect(
        submitStewardRecords("earlier-digest", [proposal], root),
      ).toMatchObject({ ok: true });
      const duplicate = await tick(w);
      const repeated = "the rearm was already proposed on these facts";
      expect(stewardRecords(digest.value.repo, root)[1]?.refusal).toMatchObject(
        { reason: repeated },
      );
      expect(duplicate.repos[0]?.unplaced).toContainEqual(
        expect.objectContaining({ reason: repeated }),
      );
    }, 60_000);
  }

  test("a transient recovery waits for an account, then launches once and spends the shared recovery budget", async () => {
    const w = fixture();
    machineFile(
      w,
      [{ ...account(w, "a", "a@example.com"), max: 1 }],
      { steward: { enabled: true, every: "20m" } },
      ["steward", "rearm"],
    );
    const ws = join(w.root, "original-stopped-tree");
    checkoutOn(w.repo, ws, "feature/steward", w.env);
    const ledger = stoppedLedger(7, 2);
    ledger.driver.actor = `wt-${worktreePathKey(ws)}`;
    ledger.driver.clone = cloneId(cloneKey(join(w.repo, ".git")));
    ledger.narrative = [
      "The forge request timed out during a brief outage; retry the same operation.",
    ];
    w.setPrs("open", [openPr(7, "feature/steward")]);
    w.setComments(7, [ledgerComment(701, ledger)]);
    w.setWorkspaces([{ branch: "feature/steward", linkedPR: 7, path: ws }]);
    await tick(w);
    const root = dispatchState(w);
    const db = stateDb(root);
    const row = db.query("SELECT id FROM steward_runs LIMIT 1").get() as {
      id: string;
    };
    const digest = readStewardDigest(row.id, root);
    expect(digest.ok).toBe(true);
    if (!digest.ok) return;
    const pr = digest.value.drives[0];
    expect(pr?.class).toBe("needs-person");
    if (!pr) return;
    expect(
      submitStewardRecords(
        row.id,
        [
          {
            kind: "rearm",
            target: "PR #7",
            facts: factsOf(pr),
            class: "forge-timeout",
            reason: "the handoff records a transient forge outage",
          },
        ],
        root,
      ),
    ).toEqual({ ok: true, value: "submitted" });
    const waiting = await tick(w);
    expect(
      waiting.repos[0]?.launches.some(
        (l) => l.action === "rearm" && l.outcome === "waits",
      ),
    ).toBe(true);
    expect(stewardRecords("example-org/example-repo", root)[0]?.applied).toBe(
      false,
    );
    db.query("UPDATE launches SET exit = ? WHERE id = ?").run(
      JSON.stringify({ at: new Date().toISOString(), code: 0, signal: null }),
      row.id,
    );
    writeFileSync(join(w.dir, "orca-terminal-noop"), "");
    const recovered = await tick(w);
    expect(recovered.repos[0]?.launches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "rearm", outcome: "launched" }),
      ]),
    );
    const launch = db
      .query("SELECT id, record FROM launches WHERE action = 'rearm'")
      .get() as { id: string; record: string };
    expect(JSON.parse(launch.record).facts).toStartWith("recovery: ");
    expect(stewardRecords("example-org/example-repo", root)[0]?.applied).toBe(
      true,
    );
    // Simulate a response lost before the wrapper claimed its reservation.
    const pending = JSON.parse(launch.record);
    pending.attempts = [
      {
        at: new Date().toISOString(),
        outcome: "lost",
        detail: "response lost",
      },
    ];
    db.query(
      "UPDATE launches SET record = ?, claim = NULL, exit = NULL WHERE id = ?",
    ).run(JSON.stringify(pending), launch.id);
    const replayed = await tick(w);
    expect(replayed.repos[0]?.launches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "rearm",
          outcome: "retried",
          record: launch.id,
        }),
      ]),
    );
    expect(
      db
        .query("SELECT COUNT(*) AS n FROM launches WHERE action = 'rearm'")
        .get(),
    ).toEqual({ n: 1 });
    expect(
      (await tick(w)).repos[0]?.launches.some((l) => l.action === "rearm"),
    ).toBe(false);
  }, 60_000);

  /**
   * A drive stopped with its CI repair spent after the ordinary re-drive, a
   * steward pass that proposed the flake re-drive, and the check history the
   * apply tick reads: the failed check passed on the base when `passes`.
   */
  async function ciRedrive(passes: boolean) {
    const w = world();
    current = w;
    w.setConfig(
      "issue_tracker:\n  adapter: github\nautonomy:\n  max_level: unattended\ndispatch:\n  identity: factory-bot\n",
    );
    withOrigin(w);
    machineFile(
      w,
      [account(w, "a", "a@example.com")],
      { steward: { enabled: true, remit: ["redrive"] } },
      ["steward", "rearm"],
    );
    const stale = {
      cause: "stopped 21, CI still failing with its repair passes spent",
      change: `head ${HEAD_SHA}, stopped 21`,
      mechanicalStop: "ci-repair" as const,
    };
    const branch = "feature/7";
    const ws = join(w.root, "ci-redrive-worktree");
    checkoutOn(w.repo, ws, branch, w.env);
    w.setWorkspaces([{ branch, linkedPR: 7, path: ws }]);
    const ledger = stoppedLedger(7, 21);
    ledger.driver.actor = `wt-${worktreePathKey(w.repo)}`;
    ledger.driver.clone = cloneId(cloneKey(join(w.repo, ".git")));
    w.setPrs("open", [{ ...openPr(7, branch), baseRefOid: BASE_SHA }]);
    w.setComments(7, [ledgerComment(701, ledger)]);
    const root = dispatchState(w);
    const ordinary = earlierRecord(w, {
      id: "ordinary-ci-redrive",
      account: "a",
      facts:
        "recovery: generation 3, exit 21, heartbeat 2026-10-30T22:00:00.000Z",
      workspace: null,
      redrive: stale,
    });
    stateDb(root)
      .query("UPDATE launches SET exit = ? WHERE id = ?")
      .run(
        JSON.stringify({
          at: "2026-10-30T23:00:00.000Z",
          code: 21,
          signal: null,
        }),
        ordinary.id,
      );
    await tick(w);
    const run = stateDb(root)
      .query("SELECT id FROM steward_runs LIMIT 1")
      .get() as { id: string };
    const digest = readStewardDigest(run.id, root);
    expect(digest.ok).toBe(true);
    expect(digest.ok && digest.value.drives[0]?.stewardRedrive).toMatchObject(
      stale,
    );
    expect(
      submitStewardRecords(
        run.id,
        [
          {
            kind: "redrive",
            target: "PR #7",
            class: "flake",
            reason: "the check looks flaky",
          },
        ],
        root,
      ),
    ).toEqual({ ok: true, value: "submitted" });
    const failedCheck = {
      id: 1,
      name: "test",
      status: "completed",
      conclusion: "failure",
      started_at: "2026-10-30T21:00:00.000Z",
      completed_at: "2026-10-30T21:10:00.000Z",
      app: { slug: "ci" },
    };
    writeFileSync(
      join(w.dir, `ci-${HEAD_SHA}.json`),
      JSON.stringify([failedCheck]),
    );
    writeFileSync(
      join(w.dir, `ci-${BASE_SHA}.json`),
      JSON.stringify(passes ? [{ ...failedCheck, conclusion: "success" }] : []),
    );
    stateDb(root)
      .query("UPDATE launches SET exit = ? WHERE id = ?")
      .run(
        JSON.stringify({
          at: "2026-10-30T23:00:00.000Z",
          code: 0,
          signal: null,
        }),
        run.id,
      );
    writeFileSync(join(w.dir, "orca-terminal-noop"), "");
    return { w, root, stale, branch, ledger };
  }

  /** The apply tick's steward re-arm launch, and the redrive record as it stands after it. */
  async function applied(w: World, root: string) {
    const receipt = await tick(w);
    return {
      receipt,
      rearm: receipt.repos[0]?.launches.find(
        (launch) => launch.action === "rearm",
      ),
      kept: stewardRecords("example-org/example-repo", root)[0],
    };
  }

  /** The announcements of `change` on PR 7. */
  const announcements = (w: World, change: string) =>
    (
      JSON.parse(
        readFileSync(join(w.dir, "comments-7.json"), "utf8"),
      ) as Array<{
        body: string;
      }>
    ).filter((c) => c.body === redriveAnnouncement(change));

  test.each([
    ["no passing run", false, false],
    ["a passing base run", true, false],
    ["insufficient forge budget", true, true],
  ] as const)(
    "applies a classified CI flake proposal with %s",
    async (_, passes, lowBudget) => {
      const { w, root } = await ciRedrive(passes);
      const callsFile = join(w.dir, "gh-calls.log");
      const used = readFileSync(callsFile, "utf8").length;
      if (lowBudget) writeFileSync(join(w.dir, "rate-remaining"), "504");
      const { receipt, rearm, kept } = await applied(w, root);
      if (lowBudget) {
        expect(rearm).toBeUndefined();
        expect(kept).toMatchObject({ applied: false, effect: null });
        expect(readFileSync(callsFile, "utf8").slice(used)).not.toContain(
          "/commits/",
        );
        expect(receipt.repos[0]?.unplaced).toContainEqual({
          record: "forge",
          target: "PR #7",
          reason:
            "the tick's steward forge-read allowance has no room for the redrive's check history; the proposal waits for the next tick",
        });
        return;
      }
      if (passes) {
        expect(rearm).toMatchObject({ outcome: "launched" });
        expect(kept).toMatchObject({ applied: true, effect: rearm?.record });
        expect(readFileSync(join(w.dir, "comments-7.json"), "utf8")).toContain(
          "Jig authorized a steward redrive",
        );
        // A lost initial response reuses the admitted checkout even though
        // the stopped ledger came from a different one.
        const db = stateDb(root);
        const row = db
          .query("SELECT record FROM launches WHERE id = ?")
          .get(rearm?.record ?? "") as { record: string };
        const pending = JSON.parse(row.record);
        pending.attempts = [
          {
            at: new Date().toISOString(),
            outcome: "lost",
            detail: "response lost",
          },
        ];
        db.query(
          "UPDATE launches SET record = ?, claim = NULL, exit = NULL WHERE id = ?",
        ).run(JSON.stringify(pending), rearm?.record ?? "");
        const replayed = await tick(w);
        expect(replayed.repos[0]?.launches).toContainEqual(
          expect.objectContaining({
            action: "rearm",
            outcome: "retried",
            record: rearm?.record,
          }),
        );
      } else {
        expect(kept).toMatchObject({ applied: true, effect: "refused" });
        expect(rearm).toBeUndefined();
      }
    },
    60_000,
  );

  test("an announcement the tick's own login left counts whatever its association, so none is posted again", async () => {
    const { w, root, stale, ledger } = await ciRedrive(true);
    w.setComments(7, [
      ledgerComment(701, ledger),
      {
        id: 702,
        body: redriveAnnouncement(stale.change),
        user: { login: "drive-bot" },
        author_association: "NONE",
        updated_at: "2026-10-30T23:30:00.000Z",
      },
    ]);
    const { rearm, kept } = await applied(w, root);
    expect(rearm).toMatchObject({ outcome: "launched" });
    expect(kept).toMatchObject({ applied: true, effect: rearm?.record });
    expect(announcements(w, stale.change)).toHaveLength(1);
  }, 60_000);

  test("a hold that lands while the redrive is announced stops the start and gives the reservation back", async () => {
    const { w, root, stale, branch } = await ciRedrive(true);
    const count = join(w.dir, "list-count");
    const listed = existsSync(count) ? Number(readFileSync(count, "utf8")) : 0;
    // The tick lists the pull request's comments for the fresh read before
    // admission, for the read before the start, and then for the
    // announcement: a person's hold lands while that third listing reads.
    writeFileSync(
      join(w.dir, "write-on-list"),
      JSON.stringify({
        n: listed + 3,
        path: join(w.dir, "prs-open.json"),
        text: JSON.stringify([
          labeled({ ...openPr(7, branch), baseRefOid: BASE_SHA }, "jig:hold"),
        ]),
      }),
    );
    const { receipt, rearm, kept } = await applied(w, root);
    expect(announcements(w, stale.change)).toHaveLength(1);
    expect(rearm).toMatchObject({
      outcome: "waits",
      detail: expect.stringContaining("hold label"),
    });
    expect(rearm?.record ?? null).toBeNull();
    expect(kept).toMatchObject({ applied: false, effect: null });
    expect(
      stateDb(root)
        .query("SELECT id FROM launches WHERE action = 'rearm'")
        .all(),
    ).toEqual([{ id: "ordinary-ci-redrive" }]);
    expect(receipt.repos[0]?.launches).toHaveLength(1);
  }, 60_000);

  test("an unstarted steward redrive whose head moved is released, its reservation still spent", async () => {
    const { w, root, branch } = await ciRedrive(true);
    const { rearm, kept } = await applied(w, root);
    expect(rearm).toMatchObject({ outcome: "launched" });
    expect(kept).toMatchObject({ applied: true });
    const db = stateDb(root);
    const id = rearm?.record ?? "";
    const row = db
      .query("SELECT record FROM launches WHERE id = ?")
      .get(id) as { record: string };
    // A tick that stopped between writing the record and its launch.
    const pending = JSON.parse(row.record);
    pending.attempts = [];
    delete pending.launchCalled;
    db.query(
      "UPDATE launches SET record = ?, claim = NULL, exit = NULL WHERE id = ?",
    ).run(JSON.stringify(pending), id);
    w.setPrs("open", [
      {
        ...openPr(7, branch, { headRefOid: "b".repeat(40) }),
        baseRefOid: BASE_SHA,
      },
    ]);
    const replayed = await tick(w);
    expect(replayed.repos[0]?.launches).toContainEqual(
      expect.objectContaining({
        action: "rearm",
        record: id,
        detail: expect.stringContaining(
          "its unstarted steward re-drive record was released",
        ),
      }),
    );
    expect(db.query("SELECT id FROM launches WHERE id = ?").get(id)).toBeNull();
    expect(stewardRecords("example-org/example-repo", root)[0]).toMatchObject({
      applied: true,
    });
  }, 60_000);
});
