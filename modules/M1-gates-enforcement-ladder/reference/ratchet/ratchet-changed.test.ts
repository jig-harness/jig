import { expect, test } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  expectApproved,
  gate,
  repo,
  sh,
  todoCounter,
  toolPath,
} from "./ratchet-test-support.ts";

const lineCounter = {
  name: "source-size",
  format: "file-lines",
  limit: 10,
  files: "\\.ts$",
  exclude: "(^|/)generated/",
};

const skillBodyCounter = {
  name: "skill-body-size",
  format: "file-lines",
  per: "file",
  limit: 5,
  files: "^skills/[^/]+/SKILL\\.md$",
};

// Assemble suppression tokens dynamically so this test fixture never adds
// literal suppression markers to the repository's own grep ratchet.
const BIOME_SUPPRESS = ["biome", "ignore"].join("-");
const TS_SUPPRESS = ["@ts", "expect-error"].join("-");

const suppressionsCounter = {
  name: "suppressions",
  format: "grep",
  files: "\\.ts$",
  patterns: {
    "biome-ignore": `${BIOME_SUPPRESS}\\s`,
    "ts-expect-error": `${TS_SUPPRESS}\\b`,
  },
};

const wiring = {
  counters: [lineCounter, skillBodyCounter, suppressionsCounter, todoCounter],
  configs: [],
};

function runChanged(dir: string, extra: Record<string, string> = {}) {
  return sh(
    dir,
    process.execPath,
    [gate, "--config", "ratchet.json", "--base", "main", "--changed-only"],
    { PATH: toolPath, ...extra },
  );
}

const lines = (n: number, text = "export const x = 1;") =>
  `${Array.from({ length: n }, (_, i) => `${text} // ${i}`).join("\n")}\n`;

test("changed-only fails on source-size growth in modified or untracked files and ignores unchanged excess", () => {
  const r = repo(
    {
      "unchanged.ts": lines(15),
      "small.ts": lines(5),
    },
    wiring,
  );
  // No changes: passes even though unchanged.ts is over the limit and no SKILL.md exists.
  const clean = runChanged(r.dir);
  expect(clean.code).toBe(0);
  expect(clean.out).toContain("ratchet (changed-only)");

  // Growing a tracked file past the limit fails.
  r.write("small.ts", lines(14));
  const modified = runChanged(r.dir);
  expect(modified.code).toBe(1);
  expect(modified.out).toContain("source-size excess-lines: 0 → 4");
  expect(modified.out).toContain("small.ts (0 → 4)");

  // Fixing it back passes.
  r.write("small.ts", lines(10));
  expect(runChanged(r.dir).code).toBe(0);

  // Adding a new untracked file over the limit fails too.
  r.write("untracked.ts", lines(12));
  const untracked = runChanged(r.dir);
  expect(untracked.code).toBe(1);
  expect(untracked.out).toContain("untracked.ts (0 → 2)");

  // Excluded paths do not count.
  rmSync(join(r.dir, "untracked.ts"));
  r.write("generated/big.ts", lines(25));
  expect(runChanged(r.dir).code).toBe(0);
});

test("changed-only matches the full ratchet on suppression growth, cross-file moves and deletions", () => {
  const r = repo(
    {
      "a.ts": `// ${BIOME_SUPPRESS} lint: kept\nexport const a = 1;\n`,
      "b.ts": "export const b = 1;\n",
      "skills/a/SKILL.md": lines(2, "line"),
    },
    wiring,
  );
  // Adding a suppression fails.
  r.write("b.ts", `// ${BIOME_SUPPRESS} lint: added\nexport const b = 1;\n`);
  const grew = runChanged(r.dir);
  expect(grew.code).toBe(1);
  expect(grew.out).toContain("suppressions biome-ignore: 0 → 1");

  // Moving the suppression from a.ts to b.ts keeps total unchanged and passes,
  // matching full ratchet.ts.
  r.write("a.ts", "export const a = 1;\n");
  expect(runChanged(r.dir).code).toBe(0);
  expect(r.ratchet().code).toBe(0);

  // Deleting a.ts, which carried the suppression, while adding one in b.ts
  // balances to 0 net growth.
  r.write("a.ts", `// ${BIOME_SUPPRESS} lint: carried\nexport const a = 1;\n`);
  r.write("b.ts", "export const b = 1;\n");
  expect(runChanged(r.dir).code).toBe(0);
  r.write("b.ts", `// ${BIOME_SUPPRESS} lint: moved\nexport const b = 1;\n`);
  rmSync(join(r.dir, "a.ts"));
  expect(runChanged(r.dir).code).toBe(0);
  expect(r.ratchet().code).toBe(0);
});

test("changed-only enforces per-file limits even when another file shrinks", () => {
  const r = repo(
    {
      "skills/a/SKILL.md": lines(8, "line"),
      "skills/b/SKILL.md": lines(5, "line"),
    },
    wiring,
  );
  // Shrinking a does not offset growing b on a per-file counter.
  r.write("skills/a/SKILL.md", lines(3, "line"));
  r.write("skills/b/SKILL.md", lines(7, "line"));
  const res = runChanged(r.dir);
  expect(res.code).toBe(1);
  expect(res.out).toContain("skill-body-size excess-lines");
  expect(res.out).toContain("skills/b/SKILL.md (0 → 2)");
});

test("changed-only reads multi-byte UTF-8 base files accurately from git", () => {
  const r = repo(
    {
      "utf8.ts": `// —→ café 日本語 TODO\nexport const s = "🚀";\n`,
      "second.ts": `// —→ second file\nexport const t = "✨";\n`,
    },
    wiring,
  );
  // Both files change, so one `git cat-file --batch` returns two multi-byte
  // blobs; git lists second.ts first, so utf8.ts is read at the byte offset
  // the first blob's size leaves. The base blob carries a TODO, so a reader
  // that returns empty or truncated text for utf8.ts loses that count and
  // reports growth here.
  r.write(
    "utf8.ts",
    `// —→ café 日本語 TODO changed\nexport const s = "🚀";\n`,
  );
  r.write("second.ts", `// —→ second file changed\nexport const t = "✨";\n`);
  expect(runChanged(r.dir).code).toBe(0);

  // Growing past the decoded base count is reported against that base.
  r.write(
    "utf8.ts",
    `// —→ café 日本語 TODO changed TODO\nexport const s = "🚀";\n`,
  );
  const failed = runChanged(r.dir);
  expect(failed.code).toBe(1);
  expect(failed.out).toContain("todo todo: 1 → 2");
  expect(failed.out).toContain("utf8.ts (1 → 2)");
});

test.skipIf(skipsOnWindows("file-system", "makes symbolic links"))(
  "changed-only reads a base file through a symlink in the base tree",
  () => {
    const r = repo(
      {
        "real.ts": "// TODO: kept\nexport const real = 1;\n",
        "next.ts": "// TODO: kept\n// TODO: added\nexport const next = 2;\n",
      },
      wiring,
    );
    const git = (...args: string[]) => {
      const res = sh(r.dir, "git", args);
      expect(res.code).toBe(0);
    };
    // The base points link.ts at real.ts; changing the link's spelling makes
    // link.ts the changed file, so its base text comes through the symlink.
    git("checkout", "-q", "main");
    symlinkSync("real.ts", join(r.dir, "link.ts"));
    git("add", "-A");
    git("commit", "-q", "--amend", "--no-edit");
    git("checkout", "-q", "-B", "work");
    rmSync(join(r.dir, "link.ts"));
    symlinkSync("./real.ts", join(r.dir, "link.ts"));
    // The link still reaches the same target, so the count does not grow.
    expect(runChanged(r.dir).code).toBe(0);

    // Pointing the link at a target with a higher count is reported against
    // the base target: reading the current target as the base would see 2 → 2
    // and pass.
    rmSync(join(r.dir, "link.ts"));
    symlinkSync("next.ts", join(r.dir, "link.ts"));
    const grown = runChanged(r.dir);
    expect(grown.code).toBe(1);
    expect(grown.out).toContain("todo todo: 1 → 2");
    expect(grown.out).toContain("link.ts (1 → 2)");
  },
);

test("changed-only rejects local counter wiring loosenings unless approved with Ratchet-Loosen", () => {
  const r = repo(
    { "a.ts": lines(5), "skills/a/SKILL.md": lines(2, "line") },
    wiring,
  );
  const looser = {
    ...wiring,
    counters: wiring.counters.map((c) =>
      c.name === "source-size" ? { ...c, limit: 20 } : c,
    ),
  };
  r.write("ratchet.json", JSON.stringify(looser));
  r.commit("raise source-size limit");
  const refused = runChanged(r.dir);
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("ratchet wiring: counter source-size");

  expectApproved(r, refused.out);
  expect(runChanged(r.dir).code).toBe(0);
});

test("changed-only rejects conflicting flags and handles a missing merge base like the full gate", () => {
  const r = repo({ "a.ts": lines(5) }, wiring);
  const conflict = sh(
    r.dir,
    process.execPath,
    [gate, "--config", "ratchet.json", "--report", "--changed-only"],
    { PATH: toolPath },
  );
  expect(conflict.code).toBe(2);

  const localMissing = sh(
    r.dir,
    process.execPath,
    [
      gate,
      "--config",
      "ratchet.json",
      "--base",
      "no-such-branch",
      "--changed-only",
    ],
    { PATH: toolPath },
  );
  expect(localMissing.code).toBe(0);
  expect(localMissing.out).toContain("comparison skipped");

  const ciMissing = sh(
    r.dir,
    process.execPath,
    [
      gate,
      "--config",
      "ratchet.json",
      "--base",
      "no-such-branch",
      "--changed-only",
    ],
    { PATH: toolPath, CI: "true" },
  );
  expect(ciMissing.code).toBe(2);
});
