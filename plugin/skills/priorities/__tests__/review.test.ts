/**
 * The priorities skill's `review` mode, run as a subprocess: a review on
 * demand from the dispatcher's newest ranking, an unchanged input reported
 * as reused, a fresh review on request, and a pass's submission checked
 * against the closed schema and the review it was made from.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { rank } from "../../../shared/priorities/ranker.ts";
import { input, item } from "../../../shared/__tests__/priorities-fixtures.ts";

const script = join(import.meta.dir, "..", "scripts", "priorities.ts");
const plugin = join(import.meta.dir, "..", "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "jig-priorities-review-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;

function env(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("JIG_") && !k.startsWith("DRIVE_PR_"))
      out[k] = v;
  out.HOME = home;
  out.JIG_HOME = join(home, ".jig");
  return out;
}

function run(home: string, args: string[]) {
  const result = Bun.spawnSync([process.execPath, script, "review", ...args], {
    cwd: scratch,
    env: env(home),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ...result,
    out: result.stdout.toString() + result.stderr.toString(),
  };
}

/** A home whose dispatcher state holds a ranking of acme/widgets with one Urgent item. */
function seededHome(): string {
  const home = join(scratch, `home-${n++}`);
  const root = join(home, ".local", "state", "jig", "dispatch");
  mkdirSync(root, { recursive: true });
  const ranked = input({
    snapshot: {
      readAt: "2026-11-17T06:00:00.000Z",
      items: [item("#101", { priority: 1 }), item("#102")],
    },
  });
  const seed = join(scratch, `seed-${n++}.ts`);
  writeFileSync(
    seed,
    [
      `import { stateDb } from ${JSON.stringify(join(plugin, "dispatch/lib/state.ts"))};`,
      `import { saveRanking } from ${JSON.stringify(join(plugin, "dispatch/lib/allocation-store.ts"))};`,
      `const db = stateDb(${JSON.stringify(root)});`,
      `saveRanking(db, "acme/widgets", ${JSON.stringify(ranked)}, ${JSON.stringify(rank(ranked))}, {}, 1);`,
      "db.close();",
    ].join("\n"),
  );
  const seeded = Bun.spawnSync([process.execPath, seed], {
    env: env(home),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(seeded, 0, "seed");
  return home;
}

function json(
  home: string,
  args: string[],
): {
  status: string;
  run?: string;
  report?: {
    inputHash: string;
    reusedFrom: string | null;
    urgent: { issues: Array<{ key: string }> };
  };
  digest?: {
    items: Array<{ key: string }>;
    needs: unknown[];
    capacity: unknown;
  } | null;
} {
  const result = run(home, [...args, "--json"]);
  expectSpawnExit(result, 0, "review");
  return JSON.parse(result.stdout.toString());
}

describe("review on demand", () => {
  test("reviews, then reports an unchanged input as reused, and reviews again when asked fresh", () => {
    const home = seededHome();
    const first = run(home, ["--repo", "acme/widgets"]);
    expectSpawnExit(first, 0, "first review");
    expect(first.out).toContain("progress review of acme/widgets: reviewed");
    // The tick's reading behind this ranking is not recorded as whole, so the Urgent set is marked incomplete.
    expect(first.out).toContain("Urgent: reading incomplete; known: #101");
    expect(first.out).toContain("input epics: partial, not read");
    const again = run(home, ["--repo", "acme/widgets"]);
    expectSpawnExit(again, 0, "second review");
    expect(again.out).toContain("reused the output of review");
    expect(again.out).toContain("Urgent: reading incomplete; known: #101");
    const fresh = run(home, ["--repo", "acme/widgets", "--fresh"]);
    expectSpawnExit(fresh, 0, "fresh review");
    expect(fresh.out).toContain(": reviewed, run ");
  });

  test("says so when there is no ranking to review", () => {
    const home = join(scratch, `empty-${n++}`);
    mkdirSync(home, { recursive: true });
    const result = run(home, ["--repo", "acme/widgets"]);
    expectSpawnExit(result, 1, "no ranking");
    expect(result.out).toContain("no ranking of acme/widgets");
  });
});

describe("a pass's submission", () => {
  const submit = (home: string, value: unknown) => {
    const file = join(scratch, `submission-${n++}.json`);
    writeFileSync(file, JSON.stringify(value));
    return run(home, ["--repo", "acme/widgets", "--submit", file]);
  };
  const owed = (inputRevision: string, targets = ["#101"]) => ({
    kind: "decision-owed",
    scope: "acme/widgets",
    targets,
    evidence: ["item:#101"],
    inputRevision,
    noMovementMs: 259_200_000,
    facts: {
      decision: "d-1",
      ownerRole: "maintainer",
      ageMs: 1000,
      blocked: ["#101"],
      options: ["split", "defer"],
    },
  });

  test("keeps a checked judgment finding made from the last review", () => {
    const home = seededHome();
    const review = json(home, ["--repo", "acme/widgets"]);
    // The pass reads the digest the review was made from in the same output.
    expect(review.digest?.items.map((i) => i.key)).toEqual(["#101", "#102"]);
    expect(review.digest?.needs).toEqual([]);
    const reused = json(home, ["--repo", "acme/widgets"]);
    expect(reused.status).toBe("reused");
    expect(reused.digest?.items.map((i) => i.key)).toEqual(["#101", "#102"]);
    const hash = review.report?.inputHash ?? "";
    const kept = submit(home, {
      inputRevision: hash,
      findings: [owed(hash)],
    });
    expectSpawnExit(kept, 0, "submission");
    expect(kept.out).toContain("kept 1 finding(s) and 0 file draft(s)");
  });

  test("refuses a stale input, an unread target, a mechanical kind and an unchecked draft", () => {
    const home = seededHome();
    const hash = json(home, ["--repo", "acme/widgets"]).report?.inputHash ?? "";
    const stale = submit(home, {
      inputRevision: hash,
      findings: [owed("not-the-hash")],
    });
    expectSpawnExit(stale, 1, "stale");
    expect(stale.out).toContain("read the digest again");
    const unread = submit(home, {
      inputRevision: hash,
      findings: [owed(hash, ["#999"])],
    });
    expectSpawnExit(unread, 1, "unread target");
    expect(unread.out).toContain("targets the review did not read: #999");
    const mechanical = submit(home, {
      inputRevision: hash,
      findings: [
        {
          ...owed(hash),
          kind: "urgent",
          facts: { issues: [], stalled: "#101", lastMovement: "x" },
        },
      ],
    });
    expectSpawnExit(mechanical, 1, "mechanical");
    expect(mechanical.out).toContain("the review's own");
    const draft = submit(home, {
      inputRevision: hash,
      findings: [],
      drafts: [
        {
          id: "d",
          finding: "f",
          title: "t",
          body: "b",
          labels: [],
          checks: {},
        },
      ],
    });
    expectSpawnExit(draft, 1, "draft");
    expect(draft.out).toContain("taxonomy check");
  });
});

test("the skill's description names its review mode", () => {
  const skill = readFileSync(join(import.meta.dir, "..", "SKILL.md"), "utf8");
  const description = /^description: "(.*)"$/m.exec(skill)?.[1] ?? "";
  expect(description).toContain("progress review");
});
