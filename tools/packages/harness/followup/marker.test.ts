/**
 * The follow-up marker command (`scripts/marker.ts`) against the drive's fake
 * forge: `claim` posts a person's run's marker and stops behind an earlier
 * trusted one (a person's, or a frozen dispatcher's tick marker), `check`
 * re-reads it, `done` marks it done, `failed` leaves it and records through
 * the state label, each with its exit code. The guard runs the same check
 * with no injected runner.
 */
import { scriptArgs } from "../skill-script.ts";
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { claimBody } from "../../../../packages/harness/src/shared/records/forge-claims.ts";
import {
  FOLLOWUP_CLAIM,
  manualClaim,
} from "../../../../packages/harness/src/shared/records/followup-claims.ts";
import {
  type FakeForge,
  fakeForge,
  forgeComment,
} from "../../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import { guard } from "../../../../packages/harness/src/skills/followup/lib/guard.ts";
import {
  failedRunExit,
  parseMarkerArguments,
} from "../../../../packages/harness/src/skills/followup/marker.ts";
import {
  labelFailed,
  labelFollowupEnd,
} from "../../../../packages/harness/src/skills/followup/lib/marker-label.ts";
import { ok } from "../../../../plugin/shared/outcome.ts";
import type { FollowupLabel } from "../../../../packages/harness/src/skills/followup/lib/marker-label.ts";

const MARKER = scriptArgs("followup/marker");
const WRITER = { host: "sha256:0123456789abcdef" };
const REPO = "acme/shop";
const TICK_RECORD = "20261105T090000Z-aaaaaaaa";

interface Posted {
  id: number;
  body: string;
}
const posted = (forge: FakeForge) => forge.comments() as Posted[];

const forges: FakeForge[] = [];
afterEach(() => {
  for (const f of forges.splice(0)) f.close();
});

function forgeWith(comments: unknown[]): FakeForge {
  const forge = fakeForge(comments, { login: "drive-bot" });
  forges.push(forge);
  return forge;
}

/** A person's marker comment, by `login` (done or still running). */
function manualComment(id: number, login = "maintainer", done = false) {
  return forgeComment(
    id,
    claimBody(FOLLOWUP_CLAIM, manualClaim(999, WRITER, done)),
    login,
  );
}

/** A tick marker as the frozen dispatcher posts it, with the answer when it has one. */
function tickComment(id: number, outcome?: "done" | "failed") {
  return forgeComment(
    id,
    claimBody(FOLLOWUP_CLAIM, {
      key: "followup",
      writer: WRITER,
      payload: {
        pr: 999,
        run: "tick",
        record: TICK_RECORD,
        host: "sha256:aaaaaaaaaaaaaaaa",
        ...(outcome === undefined ? {} : { outcome }),
      },
      text: `jig dispatch follow-up · record: ${TICK_RECORD}`,
    }),
    "dispatcher-bot",
  );
}

async function marker(forge: FakeForge, args: string[]) {
  const proc = Bun.spawn([process.execPath, ...MARKER, ...args], {
    cwd: forge.repo,
    env: forge.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const withRepo = (...args: string[]) => [...args, "--repo", REPO];

describe("marker claim", () => {
  it("posts a person's marker and prints its comment id", async () => {
    const forge = forgeWith([]);
    const out = await marker(forge, withRepo("claim", "999"));
    expectSpawnExit(out, 0);
    const [first, ...rest] = posted(forge);
    expect(rest).toEqual([]);
    expect(JSON.parse(out.stdout)).toEqual({ pr: 999, comment: first?.id });
    expect(first?.body).toContain("<!-- jig-dispatch-followup -->");
    expect(first?.body).toContain('"run":"manual"');
  });

  it("stops behind an earlier trusted marker, deleting its own", async () => {
    const forge = forgeWith([manualComment(50)]);
    const out = await marker(forge, withRepo("claim", "999"));
    expectSpawnExit(out, 3);
    expect(out.stderr).toContain(
      "followup marker: an earlier marker (comment 50",
    );
    expect(posted(forge).map((c) => c.id)).toEqual([50]);
  });

  it("stops behind a marker the dispatcher's tick posted, which holds like any other", async () => {
    const forge = forgeWith([tickComment(50)]);
    const out = await marker(forge, withRepo("claim", "999"));
    expectSpawnExit(out, 3);
    expect(posted(forge)).toHaveLength(1);
  });

  it("is not held by a comment from an author the forge does not vouch for", async () => {
    const forge = forgeWith([
      { ...manualComment(50, "stranger"), author_association: "NONE" },
    ]);
    const out = await marker(forge, withRepo("claim", "999"));
    expectSpawnExit(out, 0);
  });
});

describe("marker check", () => {
  it("exits 0 while the caller's marker is the earliest", async () => {
    const forge = forgeWith([manualComment(50, "drive-bot")]);
    expectSpawnExit(
      await marker(forge, withRepo("check", "999", "--comment", "50")),
      0,
    );
  });

  it("exits 3 once an earlier trusted marker has appeared", async () => {
    const forge = forgeWith([
      manualComment(40),
      manualComment(50, "drive-bot"),
    ]);
    const out = await marker(
      forge,
      withRepo("check", "999", "--comment", "50"),
    );
    expectSpawnExit(out, 3);
    expect(out.stderr).toContain("comment 40");
  });

  it("exits 2 for a comment that is no trusted marker", async () => {
    const forge = forgeWith([forgeComment(50, "just a remark", "drive-bot")]);
    expectSpawnExit(
      await marker(forge, withRepo("check", "999", "--comment", "50")),
      2,
    );
  });

  it("exits 2 without --comment, and 2 for a usage error", async () => {
    const forge = forgeWith([]);
    expectSpawnExit(await marker(forge, withRepo("check", "999")), 2);
    expectSpawnExit(await marker(forge, ["frobnicate", "1"]), 2);
    expectSpawnExit(await marker(forge, ["claim", "abc"]), 2);
  });
});

describe("marker done and failed", () => {
  it("marks a person's marker done, keeping its comment", async () => {
    const forge = forgeWith([manualComment(50, "drive-bot")]);
    writeFileSync(join(forge.dir, "label-config"), "{}");
    const out = await marker(forge, withRepo("done", "999", "--comment", "50"));
    expectSpawnExit(out, 0);
    const [comment] = posted(forge);
    expect(comment?.body).toContain('"outcome":"done"');
    expect(comment?.body.split("\n").at(-1)).toBe(
      "jig dispatch follow-up · run: manual · outcome: done",
    );
  });

  it("reports an incomplete label and retries an already completed marker without editing it", async () => {
    const forge = forgeWith([manualComment(50, "drive-bot")]);
    const args = withRepo("done", "999", "--comment", "50");
    writeFileSync(
      join(forge.dir, "label-config"),
      "dispatch:\n  labels:\n    enabled: true\n",
    );
    writeFileSync(join(forge.dir, "reject-label"), "");
    const first = await marker(forge, args);
    expectSpawnExit(first, 1);
    expect(first.stderr).toContain("marker is done");
    expect(posted(forge)[0]?.body).toContain('"outcome":"done"');

    rmSync(join(forge.dir, "reject-label"));
    expectSpawnExit(await marker(forge, args), 0);
    expect(
      forge
        .calls()
        .filter(
          (call) =>
            call.includes("PATCH") && call.includes("/issues/comments/50"),
        ),
    ).toHaveLength(1);
    expect(readFileSync(join(forge.dir, "label"), "utf8")).toContain(
      "followed-up",
    );
  });

  it("refuses to mark a marker the dispatcher posted, exit 2", async () => {
    const forge = forgeWith([tickComment(50)]);
    const out = await marker(forge, withRepo("done", "999", "--comment", "50"));
    expectSpawnExit(out, 2);
    expect(out.stderr).toContain("jig dispatch result");
    expect(posted(forge)[0]?.body).not.toContain('"outcome"');
  });

  it("refuses once an earlier marker holds the follow-up", async () => {
    const forge = forgeWith([
      manualComment(40),
      manualComment(50, "drive-bot"),
    ]);
    expectSpawnExit(
      await marker(forge, withRepo("done", "999", "--comment", "50")),
      3,
    );
  });

  it("leaves the marker as it is when a run failed, and exits 1 where the label cannot be written", async () => {
    const forge = forgeWith([manualComment(50, "drive-bot")]);
    const before = posted(forge)[0]?.body;
    const out = await marker(
      forge,
      withRepo("failed", "999", "--comment", "50"),
    );
    expectSpawnExit(out, 1);
    expect(posted(forge)[0]?.body).toBe(before);
  });
});

describe("failed run's label", () => {
  const target = { repo: REPO, pr: 7 };
  const label = (write: FollowupLabel["write"]): FollowupLabel => ({
    write,
    line: null,
  });

  it("says labels that are off record nothing, and still exits 0", () => {
    expect(failedRunExit(target, label({ outcome: "off" }))).toBe(0);
  });

  it("exits 1 for a label that was not written", () => {
    for (const outcome of ["refused", "unreadable", "defect"] as const)
      expect(failedRunExit(target, label({ outcome, detail: "nope" }))).toBe(1);
  });

  it("exits 0 for a label already there or written", () => {
    expect(failedRunExit(target, label({ outcome: "agrees" }))).toBe(0);
    expect(
      failedRunExit(target, label({ outcome: "written", detail: "+x" })),
    ).toBe(0);
  });

  it("writes the state label through the repository's own setting and forge", async () => {
    const edits: string[][] = [];
    const written = await labelFollowupEnd({
      slug: REPO,
      pr: 7,
      outcome: "failed",
      settings: async () =>
        ok({
          slug: REPO,
          config: { enabled: true, prefix: "jig:" },
        } as never),
      forge: {
        labels: async () => ok({ labels: [] }),
        edit: async (_pr, add, remove) => {
          edits.push([...add], [...remove]);
          return ok(undefined);
        },
      },
    });
    expect(labelFailed(written)).toBe(false);
    expect(written.write.outcome).toBe("written");
    expect(edits[0]?.some((l) => l.endsWith("followup-failed"))).toBe(true);
  });

  it("reports labels that cannot be read as not written", async () => {
    const written = await labelFollowupEnd({
      slug: REPO,
      pr: 7,
      outcome: "done",
      settings: async () => ({
        ok: false,
        failure: { code: "unreadable", reason: "no config" },
      }),
    });
    expect(labelFailed(written)).toBe(true);
    expect(written.line).toContain("dispatch.labels does not read");
  });
});

describe("the command line", () => {
  it("reads each verb with its pull request, marker and repository", () => {
    expect(parseMarkerArguments(["claim", "7"])).toEqual({
      verb: "claim",
      pr: 7,
      comment: null,
      repo: null,
    });
    expect(
      parseMarkerArguments(["done", "7", "--comment", "42", "--repo", REPO]),
    ).toEqual({ verb: "done", pr: 7, comment: 42, repo: REPO });
  });

  it("refuses what is not a command line", () => {
    for (const argv of [
      [],
      ["claim"],
      ["claim", "0"],
      ["claim", "7", "8"],
      ["claim", "9007199254740993"],
      ["claim", "9".repeat(400)],
      ["check", "7", "--comment", "x"],
      ["check", "7", "--comment", "0"],
      ["check", "7", "--comment", "9007199254740993"],
      ["check", "7", "--comment", "9".repeat(400)],
      ["claim", "7", "--repo", "noslash"],
      ["claim", "7", "--bogus"],
    ])
      expect(typeof parseMarkerArguments(argv)).toBe("string");
  });
});

describe("guard without an injected runner", () => {
  it("runs this skill's marker check against the forge and passes its exits on", async () => {
    const forge = forgeWith([
      manualComment(40),
      manualComment(50, "drive-bot"),
    ]);
    const previous = { ...process.env };
    Object.assign(process.env, forge.env);
    // The harness starts nothing while one of these is set; its launcher takes them out.
    for (const name of Object.keys(process.env))
      if (name.startsWith("BUN_")) delete process.env[name];
    try {
      const held = await guard(999, 40, {
        mode: "post-merge",
        repo: REPO,
      });
      expect(held).toMatchObject({ exit: 0 });
      const lost = await guard(999, 50, { mode: "post-merge", repo: REPO });
      expect(lost.exit).toBe(3);
      expect(lost.message).toContain("comment 40");
      const none = await guard(999, 77, { mode: "post-merge", repo: REPO });
      expect(none.exit).toBe(2);
    } finally {
      for (const key of Object.keys(process.env))
        if (!(key in previous)) delete process.env[key];
      Object.assign(process.env, previous);
    }
  });
});
