/**
 * drive-pr suite: drive.ts and the drive ledger on the pull request —
 * seeding a clone from it, yielding to a newer generation, refusing a
 * version it does not read, ignoring an untrusted ledger, refusing to drive
 * beside another clone's driver, the cross-clone takeover claim, a takeover
 * of this clone's own driver that ended without writing its stop, and a driver
 * standing down at a round boundary on a newer claim. The stub forge's
 * comments are `issue-comments.json` in the fixture directory.
 */
import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderClaim,
  renderLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { worktreePathKey } from "../../../packages/harness/src/skills/drive-pr/lib/state/actor.ts";
import {
  cloneId,
  hostLabel,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-mirror.ts";
import { writeDriverRecord } from "../../../packages/harness/src/skills/drive-pr/lib/ledger-stop.ts";
import {
  type Fixture,
  makeScratchRepo,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  awaitFixtureMarker,
  blockedPassScript,
  runDriveIn,
  spawnDriveIn,
  state,
} from "./drive-loop-harness.ts";
import { deadPid } from "./ledger-stop-fixtures.ts";
import { writeState } from "./state-rows.ts";

useDrivePrSuite();

const LEDGER_ON = { env: { DRIVE_PR_LEDGER: "on" } };
const PASS = ["--no-head-sync", "--", "sh", "-c", ": pass for 999"];
const OTHER_ACTOR = "wt-0123456789abcdef";
const SHA = "a91d4f7c05444444444444444444444444444444";

function ledger(
  generation: number,
  round: number,
  driver: Partial<Ledger["driver"]> = {},
): Ledger {
  return ledgerFromState(
    {
      ...freshState(999),
      rounds: round,
      phase: "pass",
      lastCountedHead: SHA,
      parked: [
        {
          key: "PRRT_parked",
          kind: "thread",
          reason: "Choose the schema: a person decides.",
          round: 1,
          at: "2026-10-01T10:00:00.000Z",
        },
      ],
      held: [
        {
          key: "PRRT_held",
          kind: "thread",
          outcome: "accepted",
          round: round,
          actor: OTHER_ACTOR,
          commentUrl: "https://example.invalid/held",
          verifiedSha: SHA,
        },
      ],
    },
    {
      generation,
      driver: {
        actor: OTHER_ACTOR,
        clone: "clone-elsewhere",
        heartbeat: new Date().toISOString(),
        state: "stopped",
        exit: 8,
        ...driver,
      },
      narrative: ["The previous driver's last note."],
      claims: [],
    },
  );
}

function body(l: Ledger): string {
  const r = renderLedger(l);
  if ("error" in r) throw new Error(r.error);
  return r.body;
}

function comment(id: number, text: string, association = "MEMBER") {
  return {
    id,
    body: text,
    user: { login: association === "NONE" ? "drive-by" : "maintainer" },
    author_association: association,
    created_at: new Date().toISOString(),
    updated_at: "2026-10-01T11:00:00Z",
  };
}

function claim(clone: string, generation: number): string {
  return renderClaim({
    actor: OTHER_ACTOR,
    clone,
    generation,
    at: new Date().toISOString(),
  });
}

/** A fixture in a tree of its own, with `comments` added to the PR's. */
function withComments(name: string, f: Fixture, comments: unknown[]) {
  const tree = makeScratchRepo(`ledger-${name}`).dir;
  const { dir, stateDir } = writeFixture(f, tree);
  appendComments(dir, comments);
  return { dir, stateDir, tree };
}

/** Add `comments` to the PR's, their members and owners among its writers. */
function appendComments(dir: string, comments: unknown[]) {
  const file = join(dir, "issue-comments.json");
  const existing = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify([...existing, ...comments]));
  addWriters(dir, comments);
}

/**
 * The fake forge answers a repository permission lookup from writers.json:
 * the members and owners among `comments` can write, as the fixture's own can.
 */
function addWriters(dir: string, comments: unknown[]) {
  const writersFile = join(dir, "writers.json");
  const writers = new Set<string>(
    JSON.parse(readFileSync(writersFile, "utf8")),
  );
  for (const c of comments as Array<{
    user?: { login?: string };
    author_association?: string;
  }>)
    if (
      ["OWNER", "MEMBER", "COLLABORATOR"].includes(
        c.author_association ?? "",
      ) &&
      typeof c.user?.login === "string"
    )
      writers.add(encodeURIComponent(c.user.login));
  writeFileSync(writersFile, JSON.stringify([...writers]));
}

async function stateOf(stateDir: string, tree: string) {
  const got = await state(stateDir, ["get", "999"], tree);
  return JSON.parse(got.stdout);
}

describe("drive.ts seeds its state from the ledger", () => {
  it("seeds a fresh clone at the ledger's round, with its parked and held items", async () => {
    const { dir, stateDir, tree } = withComments(
      "fresh",
      { prState: "MERGED" },
      [comment(500, body(ledger(4, 3)))],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("ledger: seeded from generation 4: round 3");
    const s = await stateOf(stateDir, tree);
    expect(s.rounds).toBe(3);
    expect(s.parked.map((p: { key: string }) => p.key)).toEqual([
      "PRRT_parked",
    ]);
    expect(s.held.map((h: { key: string }) => h.key)).toEqual(["PRRT_held"]);
    expect(s.ledgerGeneration).toBeGreaterThanOrEqual(4);
  });

  it("yields to a ledger newer than its own state, and keeps a state newer than the ledger", async () => {
    for (const [local, expected] of [
      [2, 4],
      [6, 7],
    ] as const) {
      const { dir, stateDir, tree } = withComments(
        `yield-${local}`,
        { prState: "MERGED" },
        [comment(500, body(ledger(5, 4)))],
      );
      writeState(stateDir, "999", {
        ...freshState(999),
        rounds: 7,
        ledgerGeneration: local,
      });
      const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
      expectSpawnExit({ ...r, stdout: null }, 5);
      expect((await stateOf(stateDir, tree)).rounds).toBe(expected);
    }
  });

  it("refuses a ledgerVersion it does not read, naming it", async () => {
    const v9 = body(ledger(4, 3)).replace(
      /"ledgerVersion":\d+/,
      '"ledgerVersion":9',
    );
    const { dir, stateDir, tree } = withComments(
      "version",
      { prState: "MERGED" },
      [comment(500, v9)],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("ledgerVersion 9");
    expect((await stateOf(stateDir, tree)).rounds).toBe(0);
  });

  it("ignores a ledger from an unassociated author, and reports it", async () => {
    const { dir, stateDir, tree } = withComments(
      "untrusted",
      { prState: "MERGED" },
      [comment(500, body(ledger(9, 6)), "NONE")],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("ledger: ignoring comment 500 by drive-by");
    expect((await stateOf(stateDir, tree)).rounds).toBe(0);
  });
});

describe("drive.ts and another clone's driver", () => {
  const FIVE_HOURS_AGO = () =>
    new Date(Date.now() - 5 * 3600_000).toISOString();

  it("refuses a plain arm beside a running driver in another clone", async () => {
    const { dir, stateDir, tree } = withComments(
      "beside",
      { prState: "MERGED" },
      [comment(500, body(ledger(4, 3, { state: "running" })))],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 13);
    expect(r.stderr).toContain("driven from another clone");
    expect(r.stderr).not.toContain("--take-over");
    expect(r.stderr).toContain("It may also have died");
    expect(r.stderr).toMatch(/a takeover is admitted from \d{4}-\d\d-\d\dT/);
  });

  it("goes by the beat the other clone's ledger declares: no takeover inside a few beats, one past them", async () => {
    for (const [minutesOld, beatSeconds, exit, says] of [
      [8, 180, 11, "within its 9-minute lease window"],
      [10, 180, 5, "past its 9-minute lease window"],
      [10, undefined, 11, "within its 240-minute lease window"],
    ] as const) {
      const driver = {
        state: "running" as const,
        heartbeat: new Date(Date.now() - minutesOld * 60_000).toISOString(),
        ...(beatSeconds === undefined ? {} : { beatSeconds }),
      };
      const { dir, stateDir, tree } = withComments(
        `beat-${minutesOld}-${beatSeconds ?? "none"}`,
        { prState: "MERGED" },
        [comment(500, body(ledger(4, 3, driver)))],
      );
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", ...PASS],
        tree,
        LEDGER_ON,
      );
      expectSpawnExit({ ...r, stdout: null }, exit);
      expect(r.stderr).toContain(says);
    }
  }, 60_000);

  it("names the takeover to a plain arm once the other clone's heartbeat has lapsed", async () => {
    const lapsed = {
      state: "running" as const,
      heartbeat: new Date(Date.now() - 600_000).toISOString(),
      beatSeconds: 180,
    };
    const { dir, stateDir, tree } = withComments(
      "beside-lapsed",
      { prState: "MERGED" },
      [comment(500, body(ledger(4, 3, lapsed)))],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 13);
    expect(r.stderr).toContain("It counts as dead, so a takeover is admitted");
    expect(r.stderr).toContain("--take-over");
  });

  for (const command of ["arm", "takeover"]) {
    it(`refuses a cross-clone ${command} over a retained process scan`, async () => {
      const reading = ledger(4, 3, {
        exit: 1,
        probe: {
          code: 1,
          state: "LIVENESS_READ_FAILED",
          reason: "pid 12 (helper): environ read failed (EACCES)",
          failure: "read",
        },
      });
      const { dir, stateDir, tree } = withComments(
        `pending-pass-${command}`,
        { prState: "MERGED" },
        [comment(500, body(reading))],
      );
      const args = command === "arm" ? PASS : ["--take-over", ...PASS];
      const result = await runDriveIn(dir, stateDir, args, tree, LEDGER_ON);
      expectSpawnExit({ ...result, stdout: null }, 11);
      expect(result.stderr).toContain(
        "stopped with an unanswered process scan",
      );
      expect(result.stderr).toContain("Re-arm from the original clone");
    });
  }

  it("refuses a takeover while the other clone's heartbeat is fresh", async () => {
    const { dir, stateDir, tree } = withComments(
      "fresh-heartbeat",
      { prState: "MERGED" },
      [comment(500, body(ledger(4, 3, { state: "running" })))],
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 11);
    expect(r.stderr).toContain("within its 240-minute lease window");
  });

  it("stands down when a rival's claim on the same generation came first", async () => {
    const { dir, stateDir, tree } = withComments(
      "claim-lost",
      { prState: "MERGED" },
      [
        comment(
          500,
          body(ledger(4, 3, { state: "running", heartbeat: FIVE_HOURS_AGO() })),
        ),
        comment(600, claim("clone-rival", 4)),
      ],
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 20);
    expect(r.stderr).toContain("standing down. Claim 600");
    // It posted its claim, append-only, and seeded nothing.
    const posted = readFileSync(join(dir, "posted.jsonl"), "utf8");
    expect(posted).toContain("drive-pr-takeover-claim");
    expect((await stateOf(stateDir, tree)).rounds).toBe(0);
  });

  it("takes the drive over when its claim is the earliest, seeding and recording it", async () => {
    const { dir, stateDir, tree } = withComments(
      "claim-won",
      { prState: "MERGED" },
      [
        comment(
          500,
          body(ledger(4, 3, { state: "running", heartbeat: FIVE_HOURS_AGO() })),
        ),
        // A rival claim posted after this driver's (the stub's ids start at 9001).
        comment(99_999, claim("clone-rival", 4)),
      ],
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain("claimed PR #999's drive (comment 9001");
    const s = await stateOf(stateDir, tree);
    expect(s.rounds).toBe(3);
    expect(s.takeovers.map((t: { verdict: string }) => t.verdict)).toEqual([
      "STALE",
    ]);
    expect(s.takeovers[0].fromActor).toBe(OTHER_ACTOR);
  });
});

/**
 * PR #999 driven at round 0 by another clone of this host, its heartbeat
 * seconds old: the driver record there names `pid`, its locks released.
 */
function onThisHost(name: string, pid: number) {
  const started = new Date(Date.now() - 60_000).toISOString();
  const clone = "0123456789abcdef";
  const staged = withComments(name, { prState: "MERGED" }, [
    comment(
      500,
      body(
        ledger(1, 0, {
          state: "running",
          clone: `${clone}@${hostLabel()}`,
          started,
          beatSeconds: 180,
        }),
      ),
    ),
  ]);
  const other = join(dirname(staged.stateDir), clone);
  mkdirSync(other, { recursive: true });
  writeDriverRecord(other, "999", {
    worktree: join(dirname(staged.tree), "another-tree"),
    started,
    pid,
    host: hostname(),
    released: true,
  });
  return staged;
}

describe("drive.ts and another clone's driver on this host", () => {
  it("arms at once past a driver that died in round 0 with its heartbeat fresh, with or without --take-over", async () => {
    for (const [name, args] of [
      ["plain", PASS],
      ["takeover", ["--take-over", ...PASS]],
    ] as const) {
      const { dir, stateDir, tree } = onThisHost(
        `gone-${name}`,
        await deadPid(),
      );
      const r = await runDriveIn(dir, stateDir, [...args], tree, LEDGER_ON);
      expectSpawnExit({ ...r, stdout: null }, 5);
      expect(r.stderr).toContain("this host shows its run ended");
      expect(r.stderr).toContain("claimed PR #999's drive");
    }
  }, 60_000);

  it("refuses both while that driver still runs", async () => {
    const sleeper = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      { stdout: "ignore", stderr: "ignore" },
    );
    try {
      for (const [name, args, exit] of [
        ["plain", PASS, 13],
        ["takeover", ["--take-over", ...PASS], 11],
      ] as const) {
        const { dir, stateDir, tree } = onThisHost(
          `alive-${name}`,
          sleeper.pid,
        );
        const r = await runDriveIn(dir, stateDir, [...args], tree, LEDGER_ON);
        expectSpawnExit({ ...r, stdout: null }, exit);
        // Alive here, it keeps the long window although its ledger beats.
        expect(r.stderr).toContain("within its 240-minute lease window");
      }
    } finally {
      sleeper.kill("SIGKILL");
      await sleeper.exited;
    }
  }, 60_000);
});

describe("drive.ts --take-over and this clone's driver the ledger still names running", () => {
  it("takes over this tree's driver that released its locks without writing its stop", async () => {
    const tree = makeScratchRepo("ledger-own-tree").dir;
    const { dir, stateDir } = writeFixture({ prState: "MERGED" }, tree);
    const actor = `wt-${worktreePathKey(tree)}`;
    const own = ledger(4, 3, {
      state: "running",
      actor,
      clone: cloneId(stateDir),
    });
    appendComments(dir, [comment(500, body(own))]);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).not.toContain("nothing to take over");
    expect(r.stderr).toContain(
      `its drive ledger names this tree's driver (${actor}) as running`,
    );
    const s = await stateOf(stateDir, tree);
    expect(
      s.takeovers.map((t: { verdict: string; fromActor: string }) => [
        t.verdict,
        t.fromActor,
      ]),
    ).toEqual([["DEAD", actor]]);
  });

  it("refuses, naming the other tree, when this clone's running driver is another tree's", async () => {
    const tree = makeScratchRepo("ledger-own-clone").dir;
    const { dir, stateDir } = writeFixture({ prState: "MERGED" }, tree);
    const own = ledger(4, 3, { state: "running", clone: cloneId(stateDir) });
    appendComments(dir, [comment(500, body(own))]);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 2);
    expect(r.stderr).toContain(
      `names this clone's driver in another working tree (actor ${OTHER_ACTOR}, whose path is not among this clone's registered working trees) as running`,
    );
    expect((await stateOf(stateDir, tree)).takeovers ?? []).toEqual([]);
  });

  it("names the path of the other working tree the running driver's actor hashes", async () => {
    const tree = makeScratchRepo("ledger-own-clone-path").dir;
    const other = `${tree}-other`;
    execFileSync("git", ["worktree", "add", "--detach", other], { cwd: tree });
    const { dir, stateDir } = writeFixture({ prState: "MERGED" }, tree);
    const own = ledger(4, 3, {
      state: "running",
      actor: `wt-${worktreePathKey(other)}`,
      clone: cloneId(stateDir),
    });
    appendComments(dir, [comment(500, body(own))]);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 2);
    expect(r.stderr).toContain(`working tree (${realpathSync(other)})`);
  });
});

/**
 * A pass that stands in for time passing: it adds `added` to the pull
 * request's comments, as another clone claiming the drive would.
 */
function passAdding(dir: string, added: unknown) {
  const claimFile = join(dir, "claim.json");
  writeFileSync(claimFile, JSON.stringify(added));
  addWriters(dir, [added]);
  const addClaim = `const fs=require("node:fs");const f=${JSON.stringify(join(dir, "issue-comments.json"))};fs.writeFileSync(f,JSON.stringify([...JSON.parse(fs.readFileSync(f,"utf8")),JSON.parse(fs.readFileSync(${JSON.stringify(claimFile)},"utf8"))]))`;
  return {
    pass: [
      "sh",
      "-c",
      [
        ": pass for 999",
        'echo "pass for 999: RAN_THE_PASS" >&2',
        `"$LEDGER_TEST_BUN" -e "$LEDGER_TEST_ADD_CLAIM"`,
      ].join("\n"),
    ],
    env: {
      DRIVE_PR_LEDGER: "on",
      LEDGER_TEST_BUN: process.execPath,
      LEDGER_TEST_ADD_CLAIM: addClaim,
    },
  };
}

describe("drive.ts stands down at a round boundary on a newer claim", () => {
  it("exits TAKEN_OVER without another pass once another clone's claim appears", async () => {
    const { dir, stateDir, tree } = withComments(
      "boundary",
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      [],
    );
    const { pass, env } = passAdding(
      dir,
      comment(99_990, claim("clone-elsewhere", 1)),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--max-rounds", "3", "--", ...pass],
      tree,
      { env },
    );
    expectSpawnExit({ ...r, stdout: null }, 20);
    expect(r.stderr).toContain("taken over. Another clone");
    expect(r.stderr).toContain("comment 99990");
    expect(r.stderr.match(/RAN_THE_PASS/g)?.length).toBe(1);
    // The round boundary before the pass wrote the ledger; nothing after.
    const posted = readFileSync(join(dir, "posted.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes("drive-pr-ledger"));
    expect(posted.length).toBeGreaterThanOrEqual(1);
    expect(posted.at(-1)).not.toContain('\\"state\\":\\"stopped\\"');
  }, 120_000);

  it("ends a takeover whose claim a rival's earlier one beat, once a lagging read shows it", async () => {
    const { dir, stateDir, tree } = withComments(
      "claim-lag",
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      [
        comment(
          500,
          body(
            ledger(4, 3, {
              state: "running",
              heartbeat: new Date(Date.now() - 5 * 3600_000).toISOString(),
            }),
          ),
        ),
      ],
    );
    // The rival's claim on the same generation has a lower id than this
    // driver's (9001) but shows only after the takeover read the claims.
    const { pass, env } = passAdding(
      dir,
      comment(600, claim("clone-rival", 4)),
    );
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--take-over", "--no-head-sync", "--max-rounds", "3", "--", ...pass],
      tree,
      { env },
    );
    expectSpawnExit({ ...r, stdout: null }, 20);
    expect(r.stderr).toContain("claimed PR #999's drive (comment 9001");
    expect(r.stderr).toContain("comment 600, which beats");
    expect(r.stderr.match(/RAN_THE_PASS/g)?.length).toBe(1);
  }, 120_000);
});

/** The last drive ledger the stub forge was sent. */
function lastLedger(dir: string): Ledger {
  const bodies = readFileSync(join(dir, "posted.jsonl"), "utf8")
    .split(/(?=\{"body":)/)
    .filter((post) => post.includes("drive-pr-ledger-data"))
    .map((post) => (JSON.parse(post) as { body: string }).body);
  const parsed = parseLedger(bodies.at(-1) ?? "");
  if (parsed?.kind !== "ledger") throw new Error("no ledger was posted");
  return parsed.ledger;
}

/** The driver of the last drive ledger the stub forge was sent. */
function lastDriver(dir: string): Ledger["driver"] {
  return lastLedger(dir).driver;
}

describe("the targeted-checks opt-in rides the ledger", () => {
  /** Another clone's stopped ledger, with or without the opt-in. */
  const elsewhere = (optIn: boolean) => {
    const l = ledger(4, 3);
    return optIn ? { ...l, targetedChecks: true } : l;
  };

  it("seeds a fresh clone with another clone's opt-in, keeps it without the flag, and publishes it again", async () => {
    const { dir, stateDir, tree } = withComments(
      "targeted-seeded",
      { prState: "MERGED" },
      [comment(500, body(elsewhere(true)))],
    );
    const r = await runDriveIn(dir, stateDir, PASS, tree, LEDGER_ON);
    expectSpawnExit({ ...r, stdout: null }, 5);
    expect(r.stderr).toContain(
      "targeted local checks: on (recorded with the drive)",
    );
    expect((await stateOf(stateDir, tree)).targetedChecks).toBe(true);
    expect(lastLedger(dir).targetedChecks).toBe(true);
  }, 60_000);

  it("takes a flag over what the ledger seeded, both ways, and publishes the flag's choice", async () => {
    const on = withComments("targeted-flag-on", { prState: "MERGED" }, [
      comment(500, body(elsewhere(false))),
    ]);
    const asked = await runDriveIn(
      on.dir,
      on.stateDir,
      ["--targeted-checks", ...PASS],
      on.tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...asked, stdout: null }, 5);
    expect(asked.stderr).toContain(
      "targeted local checks: on (--targeted-checks)",
    );
    expect((await stateOf(on.stateDir, on.tree)).targetedChecks).toBe(true);
    expect(lastLedger(on.dir).targetedChecks).toBe(true);

    const off = withComments("targeted-flag-off", { prState: "MERGED" }, [
      comment(500, body(elsewhere(true))),
    ]);
    const withdrawn = await runDriveIn(
      off.dir,
      off.stateDir,
      ["--no-targeted-checks", ...PASS],
      off.tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...withdrawn, stdout: null }, 5);
    expect(withdrawn.stderr).toContain(
      "targeted local checks: off (--no-targeted-checks)",
    );
    expect("targetedChecks" in (await stateOf(off.stateDir, off.tree))).toBe(
      false,
    );
    expect(lastLedger(off.dir).targetedChecks).toBeUndefined();
  }, 120_000);

  it("keeps the choice through a cross-clone takeover of a running ledger and hands it to the successor pass", async () => {
    const running = {
      ...ledger(4, 3, {
        state: "running",
        heartbeat: new Date(Date.now() - 5 * 3600_000).toISOString(),
      }),
      targetedChecks: true,
    };
    const { dir, stateDir, tree } = withComments(
      "targeted-takeover",
      { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
      [comment(500, body(running))],
    );
    const out = mkdtempSync(join(tmpdir(), "targeted-takeover-"));
    const marker = join(out, "pass-marker");
    const pass = [
      "sh",
      "-c",
      `printf '%s' "\${JIG_TARGETED_CHECKS-}" > "${marker}"; : pass for 999`,
    ];
    try {
      const r = await runDriveIn(
        dir,
        stateDir,
        ["--take-over", "--no-head-sync", "--max-rounds", "4", "--", ...pass],
        tree,
        LEDGER_ON,
      );
      expectSpawnExit({ ...r, stdout: null }, 6);
      expect(readFileSync(marker, "utf8")).toBe("1");
      expect((await stateOf(stateDir, tree)).targetedChecks).toBe(true);
      expect(lastLedger(dir).targetedChecks).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a changed choice whose initial ledger publication did not land", async () => {
    const { dir, stateDir, tree } = withComments(
      "targeted-publish-fail",
      { prState: "MERGED" },
      [comment(500, body(elsewhere(false)))],
    );
    writeFileSync(join(dir, "replaced-on-patch"), "");
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--targeted-checks", ...PASS],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(r.stderr).toContain("initial drive-ledger publication did not land");
  }, 60_000);
});

describe("the ledger a drive leaves as it ends", () => {
  const WORK = { threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] };

  it("says stopped with exit 1 once a pass failed", async () => {
    const { dir, stateDir, tree } = withComments("pass-failed", WORK, []);
    const r = await runDriveIn(
      dir,
      stateDir,
      ["--no-head-sync", "--", "sh", "-c", ": pass for 999; exit 3"],
      tree,
      LEDGER_ON,
    );
    expectSpawnExit({ ...r, stdout: null }, 1);
    expect(lastDriver(dir)).toMatchObject({ state: "stopped", exit: 1 });
  }, 60_000);

  it("declares the beat while a pass runs, and says stopped once a signal ended it", async () => {
    const { dir, stateDir, tree } = withComments("signalled", WORK, []);
    const started = join(dir, "pass-started");
    const driver = spawnDriveIn(
      dir,
      stateDir,
      [
        "--no-head-sync",
        "--",
        "sh",
        "-c",
        `: pass for 999\n${blockedPassScript(started, join(dir, "never"))}`,
      ],
      tree,
      LEDGER_ON,
    );
    try {
      expect(await awaitFixtureMarker(started)).toBe(true);
      const running = lastDriver(dir);
      expect(running).toMatchObject({ state: "running", beatSeconds: 180 });
      driver.kill("SIGTERM");
      const [stdout, stderr, exitCode] = await Promise.all([
        driver.stdout instanceof ReadableStream
          ? new Response(driver.stdout).text()
          : "",
        new Response(driver.stderr).text(),
        driver.exited,
      ]);
      expectSpawnExit({ stdout, stderr, exitCode }, 143);
    } finally {
      driver.kill("SIGKILL");
      await driver.exited;
    }
    const ended = lastDriver(dir);
    expect(ended.state).toBe("stopped");
    expect(ended.beatSeconds).toBeUndefined();
  }, 60_000);
});
