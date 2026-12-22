/**
 * record.ts and check-resolution.ts against real scratch repositories: the
 * dropped-change check, markers, staging, reasons, escalation, the commit
 * message, and the snapshot's operation identity.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mapResolution, ok } from "./check-resolution-fixture.ts";
import { CONFIG_BASE, CONFIG_COMBINED, type Run, Scratch } from "./scratch.ts";
import type {
  PathEntry,
  Snapshot,
} from "../../../../packages/harness/src/shared/conflicts/snapshot.ts";

let s: Scratch;
beforeEach(() => {
  s = new Scratch();
  mapResolution(s);
});
afterEach(() => s.cleanup());

function record(...args: string[]): Run {
  return s.script("record.ts", args);
}
function check(...args: string[]): Run {
  return s.script("check-resolution.ts", args);
}
/** Edit the snapshot JSON by hand, as SKILL.md allows. */
function editSnapshot(edit: (snapshot: Snapshot) => void): void {
  const file = s
    .git(
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "jig/conflicts.json",
    )
    .trim();
  const snapshot = JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  edit(snapshot);
  writeFileSync(file, JSON.stringify(snapshot));
}

describe("deleting the path", () => {
  it("passes with a reason and reports every line either side added", () => {
    s.git("rm", "-q", "src/config.ts");
    expect(
      record(
        "src/config.ts",
        "deleted",
        "--reason",
        "the configuration moves to the gateway",
      ).code,
    ).toBe(0);
    const r = check();
    ok(r, 0);
    expect(r.stdout).toContain(
      'note src/config.ts: theirs line 2 dropped: "retries: 5,"',
    );
  });
});

describe("taking one side wholesale (git checkout --ours)", () => {
  beforeEach(() => {
    s.git("checkout", "--ours", "src/config.ts");
    s.git("add", "src/config.ts");
  });

  it("fails as combined and names the other side's dropped lines, including the cleanly merged one", () => {
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs line 2 dropped: "retries: 5,"',
    );
    // The change git had merged cleanly, outside the conflict region.
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs line 8 dropped: "return "detailed";"',
    );
  });

  it("passes as ours with a reason, reporting what was dropped", () => {
    expect(
      record(
        "src/config.ts",
        "ours",
        "--reason",
        "this branch replaces the retry policy wholesale",
      ).code,
    ).toBe(0);
    const r = check();
    ok(r, 0);
    expect(r.stdout).toContain(
      'note src/config.ts: theirs line 2 dropped: "retries: 5," (decision: ours)',
    );
  });

  it("refuses to record ours without a reason, and fails a hand-written one", () => {
    const refused = record("src/config.ts", "ours");
    ok(refused, 2);
    expect(refused.stderr).toContain("ours needs --reason");

    editSnapshot((snapshot) => {
      (snapshot.paths["src/config.ts"] as PathEntry).resolution.decision =
        "ours";
    });
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain("decision 'ours' needs a reason");
  });

  it("fails a side dropping its own lines under its own decision", () => {
    expect(
      record("src/config.ts", "theirs", "--reason", "main supersedes it").code,
    ).toBe(0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'theirs line 2 dropped: "retries: 5,", although the decision keeps theirs',
    );
  });

  it("refuses regenerated for a text path, and fails a hand-written one", () => {
    const refused = record("src/config.ts", "regenerated", "--command", "true");
    ok(refused, 2);
    expect(refused.stderr).toContain(
      "regenerated applies only to lockfiles and generated files",
    );
    editSnapshot((snapshot) => {
      (snapshot.paths["src/config.ts"] as PathEntry).resolution = {
        decision: "regenerated",
        reason: null,
        command: "true",
        dropped: null,
      };
    });
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "decision 'regenerated' applies only to lockfiles and generated files",
    );
    expect(r.stdout).toContain('theirs line 2 dropped: "retries: 5,"');
  });

  it("fails a hand-written acknowledgement without a why", () => {
    editSnapshot((snapshot) => {
      (snapshot.paths["src/config.ts"] as PathEntry).resolution = {
        decision: "combined",
        reason: null,
        command: null,
        dropped: {
          why: " ",
          lines: [
            { side: "theirs", text: "retries: 5," },
            { side: "theirs", text: 'return "detailed";' },
          ],
        },
      };
    });
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "the dropped-lines acknowledgement needs a nonempty why",
    );
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs line 2 dropped: "retries: 5,"',
    );
  });

  it("passes as combined once the dropped lines are acknowledged, and only those", () => {
    const r = record(
      "src/config.ts",
      "combined",
      "--dropped",
      "the retry limit moves to the gateway",
    );
    ok(r, 0);
    expect(r.stdout).toContain('acknowledged: theirs line 2 "retries: 5,"');
    ok(check(), 0);
  });
});

describe("a correct combined resolution", () => {
  beforeEach(() => {
    s.write("src/config.ts", CONFIG_COMBINED);
    s.git("add", "src/config.ts");
    expect(
      record(
        "src/config.ts",
        "combined",
        "--reason",
        "kept the retry limit from main and this branch's timeout override",
      ).code,
    ).toBe(0);
  });

  it("passes", () => {
    const r = check();
    ok(r, 0);
    expect(r.stdout).toContain("the resolution passes");
  });

  it("--message prints the commit-message section", () => {
    const r = check("--message");
    ok(r, 0);
    expect(r.stdout).toBe(
      "Conflicts resolved:\n- src/config.ts: combined [cause: adjacent] — kept the retry limit from main and this branch's timeout override\n",
    );
  });

  it("--commit-message prepends git's prepared message without its comments", () => {
    const r = check("--commit-message");
    ok(r, 0);
    expect(r.stdout).toStartWith("Merge branch 'main' into feature\n\n");
    expect(r.stdout).not.toContain("#");
    expect(r.stdout).toContain(
      "Conflicts resolved:\n- src/config.ts: combined",
    );
  });

  it("--json carries the result and the message", () => {
    const r = check("--json");
    ok(r, 0);
    expect(JSON.parse(r.stdout)).toMatchObject({
      exit: 0,
      problems: [],
      escalations: [],
      operation: { kind: "merge" },
      message: expect.stringContaining("Conflicts resolved:\n- src/config.ts"),
    });
  });

  it("reads a staged file's line numbers when diff settings fuse its hunks", () => {
    s.git("merge", "--abort");
    s.commit("Add notes", { "notes.txt": "one\ntwo\nthree\nfour\nfive\n" });
    expect(
      s.gitTry("-c", "merge.conflictStyle=diff3", "merge", "main").code,
    ).not.toBe(0);
    ok(s.script("conflict-map.ts"), 0);
    s.write("src/config.ts", CONFIG_COMBINED);
    s.git("add", "src/config.ts");
    expect(
      record("src/config.ts", "combined", "--reason", "kept both sides").code,
    ).toBe(0);
    s.git("config", "diff.interHunkContext", "10");
    s.write(
      "notes.txt",
      "one\n<<<<<<< HEAD\ntwo\nthree\nfour\n>>>>>>> main\nfive\n",
    );
    s.git("add", "notes.txt");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM notes.txt:2: conflict marker in a staged file",
    );
    expect(r.stdout).toContain(
      "PROBLEM notes.txt:6: conflict marker in a staged file",
    );
  });

  it("scans a staged file whose zero byte lies past git's first 8000 bytes", () => {
    s.write(
      "notes.txt",
      `${"\u{1F600}".repeat(3000)}\0\n<<<<<<< HEAD\ntwo\n=======\nthree\n>>>>>>> main\n`,
    );
    s.git("add", "notes.txt");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM notes.txt:2: conflict marker in a staged file",
    );
  });

  it("finds a conflict marker in another staged file", () => {
    s.write(
      "notes.txt",
      "one\n<<<<<<< HEAD\ntwo\n=======\nthree\n>>>>>>> main\n",
    );
    s.git("add", "notes.txt");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM notes.txt:2: conflict marker in a staged file",
    );
  });

  it("fails when the working tree differs from what is staged", () => {
    s.write("src/config.ts", `${CONFIG_COMBINED}// later edit\n`);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain("the working tree differs from what is staged");
  });
});

describe("unfinished resolutions", () => {
  it("fails on markers left in a staged file, with their lines", () => {
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM src/config.ts:2: conflict marker left in the staged file",
    );
    expect(r.stdout).toContain("src/config.ts:9: conflict marker left");
    expect(check("--message").stdout).toBe("");
  });

  it("fails on a path still unmerged (not staged)", () => {
    s.write("src/config.ts", CONFIG_COMBINED);
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM src/config.ts: still unmerged: resolve it, then git add it",
    );
  });

  it("fails on a resolved path with no decision recorded", () => {
    s.write("src/config.ts", CONFIG_COMBINED);
    s.git("add", "src/config.ts");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain("no decision recorded");
  });
});

describe("escalation", () => {
  it("exits 4 and prints the question", () => {
    expect(
      record(
        "src/config.ts",
        "escalate",
        "--reason",
        "Should the timeout override apply when retries are raised?",
      ).code,
    ).toBe(0);
    const r = check();
    ok(r, 4);
    expect(r.stdout).toContain(
      "NEEDS A HUMAN src/config.ts: Should the timeout override apply when retries are raised?",
    );
    expect(check("--message").stdout).toBe("");
  });

  it("refuses escalate without the question", () => {
    const r = record("src/config.ts", "escalate");
    ok(r, 2);
    expect(r.stderr).toContain("the question to put to a human");
  });
});

describe("the snapshot's identity", () => {
  it("exits 3 when the snapshot belongs to a different operation", () => {
    s.git("merge", "--abort");
    s.git("checkout", "-q", "main");
    s.git("checkout", "-q", "-b", "other");
    s.commit("Other", {
      "src/config.ts": CONFIG_BASE.replace("retries: 3", "retries: 9"),
    });
    const merge = s.gitTry("merge", "feature");
    ok(merge, 1);
    const r = check();
    ok(r, 3);
    expect(r.stderr).toContain("belongs to a different operation");
    expect(r.stderr).toContain("conflict-map.ts");
  });

  it("exits 3 when there is no snapshot at all", () => {
    const file = s
      .git(
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "jig/conflicts.json",
      )
      .trim();
    rmSync(file);
    const r = check();
    ok(r, 3);
    expect(r.stderr).toContain("Run conflict-map.ts first");
  });

  it("record.ts exits 2 for a path that is not mapped", () => {
    const r = record("src/other.ts", "combined");
    ok(r, 2);
    expect(r.stderr).toContain("src/config.ts");
  });
});

/**
 * A merge where `main` deletes a block inside the conflict hunk's region
 * and one outside any conflict hunk, while `feature` added an option next
 * to the first block and edited a comment between them. Both deleted
 * blocks are left unchanged by `feature`.
 */
const RESTORED_BASE = `export const config = {
  retries: 3,
  legacyFallback: true,
  legacyRetry: true,
  timeout: 1000,
  name: "service",
};

export function describe() {
  return "plain";
}

export const legacy = {
  enabled: true,
  keep: true,
};
`;

const RESTORED_OURS = RESTORED_BASE.replace(
  "  retries: 3,\n",
  "  retries: 3,\n  timeoutOverride: true,\n",
).replace('return "plain"', 'return "detailed"');

const RESTORED_MAIN = RESTORED_BASE.replace(
  "  legacyFallback: true,\n  legacyRetry: true,\n",
  "",
).replace(
  "\nexport const legacy = {\n  enabled: true,\n  keep: true,\n};\n",
  "",
);

const RESTORED_COMBINED = `export const config = {
  retries: 3,
  timeoutOverride: true,
  timeout: 1000,
  name: "service",
};

export function describe() {
  return "detailed";
}
`;

const RESTORED_INSIDE = RESTORED_COMBINED.replace(
  "  timeoutOverride: true,\n",
  "  timeoutOverride: true,\n  legacyFallback: true,\n  legacyRetry: true,\n",
);

const RESTORED_OUTSIDE = `${RESTORED_COMBINED}
export const legacy = {
  enabled: true,
  keep: true,
};
`;

function mergeRestoredDeletions(
  base = RESTORED_BASE,
  ours = RESTORED_OURS,
  main = RESTORED_MAIN,
): void {
  s.cleanup();
  s = new Scratch();
  s.commit("Add the service configuration", { "src/config.ts": base });
  s.git("checkout", "-q", "-b", "feature");
  s.commit("Add a timeout override option", { "src/config.ts": ours });
  s.git("checkout", "-q", "main");
  s.commit("Retire the legacy options", { "src/config.ts": main });
  s.git("checkout", "-q", "feature");
  const merge = s.gitTry("-c", "merge.conflictStyle=diff3", "merge", "main");
  if (merge.code === 0) throw new Error("the fixture merge did not conflict");
  ok(s.script("conflict-map.ts"), 0);
}

describe("restoring a line the base branch deleted", () => {
  it("names a block restored inside a conflict hunk", () => {
    mergeRestoredDeletions();
    s.write("src/config.ts", RESTORED_INSIDE);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 4 restored: "legacyFallback: true,"',
    );
    expect(r.stdout).toContain(
      'theirs deleted, ours line 5 restored: "legacyRetry: true,"',
    );
  });

  it("names a block restored outside any conflict hunk", () => {
    mergeRestoredDeletions();
    s.write("src/config.ts", RESTORED_OUTSIDE);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 15 restored: "enabled: true,"',
    );
    expect(r.stdout).toContain(
      'theirs deleted, ours line 16 restored: "keep: true,"',
    );
  });

  it("passes when the resolution keeps the deletion", () => {
    mergeRestoredDeletions();
    s.write("src/config.ts", RESTORED_COMBINED);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);
  });

  it("reports a restored line under a decision that keeps it", () => {
    mergeRestoredDeletions();
    s.write("src/config.ts", RESTORED_INSIDE);
    s.git("add", "src/config.ts");
    expect(
      record(
        "src/config.ts",
        "ours",
        "--reason",
        "this branch keeps the legacy options",
      ).code,
    ).toBe(0);
    const r = check();
    ok(r, 0);
    expect(r.stdout).toContain(
      'theirs deleted, ours line 4 restored: "legacyFallback: true," (decision: ours)',
    );
  });

  it("fails a restored line under the decision of the side that deleted it", () => {
    mergeRestoredDeletions();
    s.write("src/config.ts", RESTORED_INSIDE);
    s.git("add", "src/config.ts");
    expect(
      record(
        "src/config.ts",
        "theirs",
        "--reason",
        "main retires the legacy options",
      ).code,
    ).toBe(0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'theirs deleted, ours line 4 restored: "legacyFallback: true,", although the decision keeps theirs',
    );
  });

  it("counts a repeated line: the occurrence the deleting side kept stays", () => {
    const base = RESTORED_BASE.replace(
      "  retries: 3,\n",
      "  retries: 3,\n  enabled: true,\n",
    );
    mergeRestoredDeletions(
      base,
      base.replace("retries: 3", "retries: 5"),
      base.replace("  retries: 3,\n  enabled: true,\n", "  retries: 3,\n"),
    );
    const resolved = base
      .replace("retries: 3", "retries: 5")
      .replace("  retries: 5,\n  enabled: true,\n", "  retries: 5,\n");
    s.write("src/config.ts", resolved);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);

    s.write("src/config.ts", base.replace("retries: 3", "retries: 5"));
    s.git("add", "src/config.ts");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 3 restored: "enabled: true,"',
    );
    expect(r.stdout).not.toContain("ours line 16 restored");
  });

  it("finds a deletion that diff settings would fuse with a nearby edit", () => {
    const main = RESTORED_MAIN.replace('name: "service"', 'name: "gateway"');
    mergeRestoredDeletions(RESTORED_BASE, RESTORED_OURS, main);
    s.git("config", "diff.interHunkContext", "10");
    s.git("config", "color.diff", "always");
    s.write(
      "src/config.ts",
      RESTORED_INSIDE.replace('name: "service"', 'name: "gateway"'),
    );
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 4 restored: "legacyFallback: true,"',
    );
  });

  it("counts an identical insertion on both sides only once", () => {
    const tail = "\nexport const limits = {\n";
    const shared = `${tail}  legacyFallback: true,\n};\n`;
    mergeRestoredDeletions(
      `${RESTORED_BASE}${tail}};\n`,
      RESTORED_OURS + shared,
      RESTORED_MAIN + shared,
    );
    s.write("src/config.ts", RESTORED_COMBINED + shared);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);

    s.write(
      "src/config.ts",
      RESTORED_INSIDE.replace("  legacyRetry: true,\n", "") + shared,
    );
    s.git("add", "src/config.ts");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 4 restored: "legacyFallback: true,"',
    );
  });

  it("counts the shared part of a partly shared insertion only once", () => {
    const tail = "\nexport const limits = {\n";
    const shared = `${tail}  legacyFallback: true,\n};\n`;
    const longer = `${tail}  legacyFallback: true,\n  strict: true,\n};\n`;
    mergeRestoredDeletions(
      `${RESTORED_BASE}${tail}};\n`,
      RESTORED_OURS + shared,
      RESTORED_MAIN + longer,
    );
    s.write("src/config.ts", RESTORED_COMBINED + longer);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);

    s.write(
      "src/config.ts",
      RESTORED_INSIDE.replace("  legacyRetry: true,\n", "") + longer,
    );
    s.git("add", "src/config.ts");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      'PROBLEM src/config.ts: theirs deleted, ours line 4 restored: "legacyFallback: true,"',
    );
  });

  it("counts the same line inserted at different positions on each side", () => {
    const tail = "\nexport const limits = {\n";
    const first = `${tail}  legacyFallback: true,\n};\n`;
    const elsewhere = RESTORED_MAIN.replace(
      '  name: "service",\n',
      '  name: "service",\n  legacyFallback: true,\n',
    );
    mergeRestoredDeletions(
      `${RESTORED_BASE}${tail}};\n`,
      RESTORED_OURS + first,
      `${elsewhere}${tail}};\n`,
    );
    const combined = RESTORED_COMBINED.replace(
      '  name: "service",\n',
      '  name: "service",\n  legacyFallback: true,\n',
    );
    s.write("src/config.ts", combined + first);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);
  });

  it("counts an insertion before a replacement as a separate edit", () => {
    const tail = "\nexport const limits = {\n  current: true,\n};\n";
    const current = "  current: true,\n";
    const fallback = "  legacyFallback: true,\n";
    mergeRestoredDeletions(
      RESTORED_BASE + tail,
      RESTORED_OURS + tail.replace(current, fallback + current),
      RESTORED_MAIN + tail.replace(current, fallback),
    );
    s.write(
      "src/config.ts",
      RESTORED_COMBINED + tail.replace(current, fallback.repeat(2)),
    );
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);
  });
});
