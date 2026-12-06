/**
 * dispatch: one tick over a fake tracker, forge and Orca, run as the
 * installed command in a child with its own home.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { lastTick, type TickReceipt } from "../receipts.ts";
import type { ParkedItem } from "../../skills/drive-pr/scripts/lib/state/schema.ts";
import {
  divergenceDecision,
  DIVERGENCE_PARK,
} from "../../skills/drive-pr/scripts/lib/driver/circuit-park.ts";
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

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  followup_command: /followup
`;

const PARK: ParkedItem = {
  key: "F1",
  kind: "finding",
  reason: "Which retry budget should the client keep?",
  round: 2,
  at: "2026-10-30T21:00:00.000Z",
  class: "design-choice",
  record:
    "Question: which retry budget should the client keep?\nOptions: (a) three retries; (b) five retries\nRecommended: (a), the budget the timeout was sized for",
};

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** One assigned item, one quota-parked pull request and one merged one. */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  w.setPrs("open", [openPr(7, "feature/7-parked")]);
  w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
  w.setPrs("merged", [mergedPr(5, "feature/5-merged", "2026-10-30T12:00:00Z")]);
  return w;
}

async function tick(w: World, ...args: string[]): Promise<TickReceipt> {
  const r = await w.dispatch([
    "--repo",
    w.repo,
    "--followup-since",
    "2026-10-30T00:00:00Z",
    "--json",
    ...args,
  ]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const actions = (receipt: TickReceipt) =>
  (receipt.repos[0]?.actions ?? []).map((a) => [a.stage, a.target, a.record]);

describe("jig dispatch reports what it would start", () => {
  it("lists one action per wanted stage, each naming the record that wants it", async () => {
    const receipt = await tick(fixture());
    expect(actions(receipt)).toEqual([
      ["pickup", "#12", "tracker"],
      ["rearm", "PR #7", "forge"],
      ["followup", "PR #5", "forge"],
    ]);
    const [pickup, rearm] = receipt.repos[0]?.actions ?? [];
    expect(pickup?.evidence.assignedBy).toBe("maintainer");
    expect(rearm?.reason).toContain("stopped 16 (quota-parked");
    expect(rearm?.evidence.generation).toBe(3);
  });

  it("removes the action of an item a running session holds", async () => {
    const w = fixture();
    w.setWorkspaces([
      { branch: "12-the-item", agents: [{ state: "working" }] },
    ]);
    const receipt = await tick(w);
    expect(actions(receipt)).toEqual([
      ["rearm", "PR #7", "forge"],
      ["followup", "PR #5", "forge"],
    ]);
    expect(receipt.repos[0]?.running.map((r) => r.target)).toEqual(["#12"]);
  });

  it("plans again for a workspace whose agent is done, with that state as evidence", async () => {
    const w = fixture();
    w.setWorkspaces([{ branch: "12-the-item", agents: [{ state: "done" }] }]);
    const receipt = await tick(w);
    const pickup = receipt.repos[0]?.actions[0];
    expect(pickup?.target).toBe("#12");
    expect(pickup?.evidence.finishedSessions).toBe("12-the-item: done");
  });

  it("gives a ledger a person stopped no action", async () => {
    const w = fixture();
    w.setComments(7, [ledgerComment(701, stoppedLedger(7, 18))]);
    const receipt = await tick(w);
    expect(actions(receipt)).toEqual([
      ["pickup", "#12", "tracker"],
      ["followup", "PR #5", "forge"],
    ]);
    expect(receipt.repos[0]?.quiet).toEqual([
      {
        target: "PR #7",
        class: "stopped-by-person",
        why: "stopped 18 (a mailbox stop): a person's stop is never re-armed",
      },
    ]);
  });

  it.each([
    ["Finish by hand", "stopped-by-person"],
    ["Continue driving", "re-armable"],
  ])(
    "launches nothing for a divergence-stop park a person answered %s unless the answer drives on",
    async (option, placed) => {
      const w = fixture();
      const divergence: ParkedItem = {
        key: DIVERGENCE_PARK,
        kind: "finding",
        reason: "diverging",
        round: 6,
        at: "2026-10-30T21:00:00.000Z",
        decision: divergenceDecision("7", [], 2),
      };
      w.setComments(7, [
        ledgerComment(701, stoppedLedger(7, 8, { parked: [divergence] })),
        {
          id: 702,
          user: { login: "maintainer" },
          author_association: "MEMBER",
          created_at: "2026-10-30T22:00:00Z",
          updated_at: "2026-10-30T22:00:00Z",
          html_url: `https://github.com/${SLUG}/pull/7#issuecomment-702`,
          body: `answer ${DIVERGENCE_PARK}: choose ${option}`,
        },
      ]);
      const receipt = await tick(w);
      const repo = receipt.repos[0];
      const on7 = repo?.actions.filter((a) => a.target === "PR #7") ?? [];
      if (placed === "stopped-by-person") {
        expect(on7).toEqual([]);
        expect(repo?.quiet).toContainEqual({
          target: "PR #7",
          class: "stopped-by-person",
          why: expect.stringContaining(
            `answered the ${DIVERGENCE_PARK} park with ${option}`,
          ),
        });
      } else {
        expect(on7.map((a) => a.reason).join("\n")).toContain(
          "every parked item answered (1): re-arm on any account",
        );
      }
    },
  );

  it("reports, and never plans, an item assigned by someone who cannot write", async () => {
    const w = fixture();
    w.setAssigner(12, "drive-by", "READ");
    const receipt = await tick(w);
    expect(actions(receipt).map((a) => a[1])).toEqual(["PR #7", "PR #5"]);
    expect(receipt.repos[0]?.unplaced[0]?.reason).toContain(
      "by drive-by, who cannot write",
    );
  });

  it("asks a person, rather than re-arming, where the runtime cannot vouch for the pull request's workspace", async () => {
    const w = fixture();
    w.setWorkspaces([
      { branch: "feature/7-parked", unverifiableTerminalCount: 1 },
    ]);
    const receipt = await tick(w);
    const repo = receipt.repos[0];
    expect(actions(receipt)).toEqual([
      ["pickup", "#12", "tracker"],
      ["notify", "PR #7", "forge"],
      ["followup", "PR #5", "forge"],
    ]);
    expect(repo?.unplaced).toEqual([]);
    const need = repo?.actions.find((a) => a.target === "PR #7");
    expect(need?.cause).toBe("needs-person");
    expect(need?.reason).toContain("stopped 16 (quota-parked");
    expect(need?.reason).toContain(
      "workspace /ws/0 has 1 terminal(s) whose agents the runtime cannot report",
    );
    expect(need?.evidence.unreportedSessions).toBe(
      "workspace /ws/0 has 1 terminal(s) whose agents the runtime cannot report",
    );
    expect(need?.notice?.key).toContain(
      "PR #7 workspace /ws/0 unreportable, ledger generation 3",
    );
    expect(need?.notice?.text).toContain("Check what holds /ws/0");
  });

  it("still notifies a parked drive whose workspace the runtime cannot vouch for", async () => {
    const w = fixture();
    w.setComments(7, [
      ledgerComment(701, stoppedLedger(7, 8, { parked: [PARK] })),
    ]);
    w.setWorkspaces([
      { branch: "feature/7-parked", unverifiableTerminalCount: 2 },
    ]);
    const receipt = await tick(w);
    const repo = receipt.repos[0];
    expect(repo?.unplaced.map((u) => u.target)).not.toContain("PR #7");
    const need = repo?.actions.find((a) => a.target === "PR #7");
    expect(need?.stage).toBe("notify");
    expect(need?.cause).toBe("parked");
    expect(need?.evidence.unreportedSessions).toBe(
      "workspace /ws/0 has 2 terminal(s) whose agents the runtime cannot report",
    );
  });

  it("holds a pull request whose workspace runs an agent beside a terminal the runtime cannot report", async () => {
    const w = fixture();
    w.setWorkspaces([
      {
        branch: "feature/7-parked",
        agents: [{ state: "working" }],
        unverifiableTerminalCount: 1,
      },
    ]);
    const receipt = await tick(w);
    expect(actions(receipt).map((a) => a[1])).toEqual(["#12", "PR #5"]);
    expect(receipt.repos[0]?.running.map((r) => r.target)).toEqual(["PR #7"]);
    expect(receipt.repos[0]?.unplaced).toEqual([]);
  });

  it("asks a person about a target whose agent has no readable state, and starts nothing for it", async () => {
    const w = fixture();
    w.setWorkspaces([
      {
        branch: "feature/7-parked",
        agents: [{} as unknown as { state: string }],
      },
    ]);
    const receipt = await tick(w);
    expect(actions(receipt)).toContainEqual(["notify", "PR #7", "forge"]);
    expect(actions(receipt)).not.toContainEqual(["rearm", "PR #7", "forge"]);
  });

  it("starts no fresh pickup where the runtime cannot vouch for its workspace", async () => {
    const w = fixture();
    w.setWorkspaces([
      {
        branch: "12-the-item",
        unverifiableTerminalCount: 1,
      },
    ]);
    const receipt = await tick(w);
    expect(receipt.repos[0]?.unplaced).toEqual([
      {
        target: "#12",
        record: "runtime",
        reason:
          "workspace /ws/0 has 1 terminal(s) whose agents the runtime cannot report",
      },
    ]);
    expect(actions(receipt).map((a) => a[1])).toEqual(["PR #7", "PR #5"]);
  });

  it("refuses a dispatch section that is a timestamp", async () => {
    const w = fixture();
    w.setConfig("dispatch: 2026-10-31\n");
    const r = await w.dispatch(["--repo", w.repo, "--json"]);
    expectSpawnExit(r, 1);
    expect((JSON.parse(r.stdout) as TickReceipt).repos[0]?.refused).toContain(
      "dispatch must be a mapping",
    );
  });

  it("reads the dispatch section from the default branch: none there, no pickups or follow-ups", async () => {
    const w = fixture();
    w.setConfig(null);
    const r = await w.dispatch(["--repo", w.repo, "--json"]);
    expectSpawnExit(r, 0);
    expect(actions(JSON.parse(r.stdout) as TickReceipt)).toEqual([
      ["rearm", "PR #7", "forge"],
    ]);
    // The checkout's own file is never read.
    expect(existsSync(join(w.repo, ".config", "jig.yaml"))).toBe(false);
    // The repository's query reads it from the default branch's head commit.
    const query = readFileSync(join(w.dir, "gh-calls.log"), "utf8")
      .split("\n")
      .find((c) => c.includes("query DispatchRepository"));
    expect(query).toContain(
      'defaultBranchRef { name target { ... on Commit { oid file(path: ".config/jig.yaml")',
    );
  });

  it("reads the dispatch section from the default branch on its own when the repository's query does not read", async () => {
    const w = fixture();
    writeFileSync(join(w.dir, "repository-query-fail"), "");
    const r = await w.dispatch(["--repo", w.repo, "--json"]);
    expectSpawnExit(r, 0);
    expect(readFileSync(join(w.dir, "gh-calls.log"), "utf8")).toContain(
      `repos/${SLUG}/contents/.config/jig.yaml?ref=main`,
    );
  });
});

describe("jig dispatch receipts", () => {
  it("writes one receipt per tick, which the next tick reads for the follow-up window", async () => {
    const w = fixture();
    await tick(w);
    const second = await w.dispatch(["--repo", w.repo, "--json"]);
    expectSpawnExit(second, 0);
    const receipt = JSON.parse(second.stdout) as TickReceipt;
    expect(receipt.repos[0]?.followupSince).toBe("2026-10-30T00:00:00.000Z");
    const listed = await w.dispatch(["receipts"]);
    expectSpawnExit(listed, 0);
    expect(listed.stdout.trim().split("\n")).toHaveLength(2);
  });

  it("carries the plugin upgrade its launcher ran into the receipt, and the listing shows it", async () => {
    const w = fixture();
    const upgrade = {
      outcome: "updated",
      detail: "claude 0.2.0 -> 0.3.0",
      at: "2026-11-07T04:00:00.000Z",
      from: "0.2.0",
      to: "0.3.0",
    };
    const r = await w.dispatch(["--repo", w.repo, "--json"], undefined, {
      JIG_SCHEDULED_UPGRADE: JSON.stringify(upgrade),
    });
    expectSpawnExit(r, 0);
    expect((JSON.parse(r.stdout) as TickReceipt).upgrade).toEqual(
      upgrade as TickReceipt["upgrade"],
    );
    const listed = await w.dispatch(["receipts"]);
    expectSpawnExit(listed, 0);
    expect(listed.stdout).toContain("  upgrade 0.2.0 -> 0.3.0  ");
    const report = await w.dispatch(["--repo", w.repo], undefined, {
      JIG_SCHEDULED_UPGRADE: JSON.stringify({ ...upgrade, outcome: "failed" }),
    });
    expectSpawnExit(report, 0);
    expect(report.stdout).toContain("upgrade: failed: claude 0.2.0 -> 0.3.0");
  });
});

describe("a tick a throw stops before its act phase", () => {
  it("writes a failed receipt, so status and doctor read it rather than the tick before", async () => {
    const w = fixture();
    const state = join(w.home, ".local", "state", "jig", "dispatch");
    const ran = await tick(w);
    expect(lastTick(state)?.runId).toBe(ran.runId);
    // A newer plugin's database, which this one refuses at the tick's start.
    const db = new Database(join(state, "state.sqlite"));
    db.run("PRAGMA user_version = 9999");
    db.close();
    for (let i = 0; i < 2; i++) {
      const refused = await w.dispatch(["--repo", w.repo, "--json"]);
      expectSpawnExit(refused, 2);
    }
    const last = lastTick(state);
    expect(last).toMatchObject({
      completed: false,
      exitStatus: 2,
      failing: { runs: 2, capped: false },
    });
    expect(last?.runId).not.toBe(ran.runId);
    expect(last?.reason).toContain("in the start phase");
  });
});

describe("a tick that finds the tick lock held", () => {
  it("keeps the upgrade its launcher ran in a receipt naming the holder", async () => {
    const w = fixture();
    const state = join(w.home, ".local", "state", "jig", "dispatch");
    // A tick that ran, before the one that finds the lock held.
    const ran = await tick(w);
    // This test's own process holds the lock, as a running tick does.
    writeFileSync(join(state, "tick.lock"), String(process.pid));
    // The act lock is waited for; the entry gives up after a second.
    const entry = join(w.root, "held.ts");
    writeFileSync(
      entry,
      `import { runTick } from ${JSON.stringify(join(import.meta.dir, "..", "tick.ts"))};
const result = await runTick({ repos: process.argv.slice(2), actLockWaitMs: 1000 });
if ("held" in result) { console.error(result.held); process.exit(3); }
process.exit(result.receipt.exitStatus);
`,
    );
    const upgrade = {
      outcome: "failed",
      detail: "network down",
      at: "2026-11-07T04:00:00.000Z",
    };
    const r = await w.dispatch([w.repo], entry, {
      JIG_SCHEDULED_UPGRADE: JSON.stringify(upgrade),
    });
    expectSpawnExit(r, 3);
    const receipts = () =>
      readdirSync(join(state, "receipts"), { recursive: true })
        .filter((name) => String(name).endsWith(".json"))
        .map(
          (name) =>
            JSON.parse(
              readFileSync(join(state, "receipts", String(name)), "utf8"),
            ) as TickReceipt,
        );
    const held = receipts().filter((one) => one.runId !== ran.runId);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      upgrade,
      repos: [],
      lockHeldBy: expect.stringContaining(String(process.pid)),
    });
    const listed = await w.dispatch(["receipts"]);
    expect(listed.stdout).toContain("lock held");
    // `jig status` and `jig doctor` still read the tick that ran as the last run.
    expect(lastTick(state)?.runId).toBe(ran.runId);

    // Without an upgrade to keep, a held tick writes nothing.
    const plain = await w.dispatch([w.repo], entry);
    expectSpawnExit(plain, 3);
    expect(receipts()).toHaveLength(2);
  });
});

describe("jig dispatch --apply", () => {
  it("is refused without a machine file, naming it, and starts nothing", async () => {
    const w = fixture();
    const r = await w.dispatch(["--repo", w.repo, "--apply"]);
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain(
      `jig dispatch --apply needs the machine file ${join(w.home, ".jig", "dispatch.yaml")}`,
    );
    const receipts = join(
      w.home,
      ".local",
      "state",
      "jig",
      "dispatch",
      "receipts",
    );
    expect(existsSync(receipts) ? readdirSync(receipts) : []).toEqual([]);
  });
});
