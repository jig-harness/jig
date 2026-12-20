import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkSkillGroups,
  duplicateMembers,
  judgeEdges,
  placeOf,
  SKILL_GROUPS,
  unnamedSkills,
} from "./check-skill-groups.ts";

const root = join(import.meta.dir, "..");
const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

/** A scratch repository holding `files`, outside any git work tree. */
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-groups-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const DRIVE = "packages/harness/src/skills/drive-pr/a.ts";
const DO_ITEM = "plugin/skills/do-item/scripts/b.ts";
const FOLLOWUP = "plugin/skills/followup/scripts/c.ts";
const MOVED = "packages/harness/src/skills/decide/d.ts";
const IMPORT_DO_ITEM =
  'import { b } from "../../../../../plugin/skills/do-item/scripts/b.ts";\nexport const a = b;\n';

describe("where an importer sits", () => {
  test("names the group of a skill script, gc and budget, and shared code", () => {
    expect(placeOf(DRIVE)).toBe("drive-pr");
    expect(placeOf(DO_ITEM)).toBe(placeOf(FOLLOWUP));
    expect(placeOf("packages/harness/src/skills/command.ts")).toBeNull();
    expect(placeOf("packages/harness/src/gc/plan.ts")).toBe("gc");
    expect(placeOf("packages/harness/src/budget/command.ts")).toBe("gc");
    expect(placeOf("packages/harness/src/skills/do-item/lib/x.ts")).toBe(
      placeOf(DO_ITEM),
    );
    expect(placeOf("packages/harness/src/skills/followup/marker.ts")).toBe(
      placeOf(FOLLOWUP),
    );
    expect(placeOf("packages/harness/src/skills/fix-ci/scripts.ts")).toBe(
      "delivery",
    );
    expect(placeOf("packages/harness/src/skills/run.ts")).toBeNull();
    expect(placeOf("plugin/shared/__tests__/x.test.ts")).toBe("shared");
    expect(placeOf("tools/drive-pr/__tests__/x.test.ts")).toBeNull();
    expect(placeOf("plugin/dispatch/a.ts")).toBeNull();
  });

  test("names the group of a skill whose scripts moved into the harness", () => {
    expect(placeOf(MOVED)).toBe("planning");
    expect(placeOf("packages/harness/src/skills/run.ts")).toBeNull();
    expect(placeOf("tools/packages/harness/decide/a.test.ts")).toBeNull();
  });

  test("lists each skill in one group only", () => {
    const skills = Object.values(SKILL_GROUPS).flat();
    expect(new Set(skills).size).toBe(skills.length);
  });
});

describe("the edges", () => {
  test("flags a script that imports another group's script, naming importer, line and remedy", () => {
    const [finding, ...rest] = judgeEdges([
      { from: DRIVE, to: DO_ITEM, line: 7 },
    ]);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ file: DRIVE, line: 7 });
    expect(finding?.problem).toContain(DO_ITEM);
    expect(finding?.remedy).toContain("plugin/shared/");
  });

  test("allows imports inside a group, into shared code and into non-script files", () => {
    expect(
      judgeEdges([
        { from: DO_ITEM, to: FOLLOWUP, line: 1 },
        { from: DRIVE, to: "plugin/shared/proc.ts", line: 1 },
        { from: "plugin/dispatch/a.ts", to: DRIVE, line: 1 },
        {
          from: "tools/drive-pr/__tests__/a.test.ts",
          to: DO_ITEM,
          line: 1,
        },
        { from: DO_ITEM, to: "plugin/skills/followup/SKILL.md", line: 1 },
      ]),
    ).toEqual([]);
  });

  test("flags an import into another skill outside its scripts/", () => {
    const findings = judgeEdges([
      { from: DRIVE, to: "plugin/skills/do-item/SKILL.ts", line: 1 },
      { from: DRIVE, to: "plugin/skills/do-item/__tests__/b.test.ts", line: 2 },
      {
        from: "plugin/shared/__tests__/a.test.ts",
        to: "plugin/skills/do-item/__tests__/fixtures.ts",
        line: 3,
      },
    ]);
    expect(findings.map((f) => f.line)).toEqual([1, 2, 3]);
    expect(findings[2]?.problem).toContain("a file of the do-item skill");
  });

  test("flags shared, gc and budget code that import any skill's scripts", () => {
    const findings = judgeEdges([
      { from: "plugin/shared/a.ts", to: DRIVE, line: 2 },
      { from: "plugin/shared/__tests__/a.test.ts", to: DRIVE, line: 3 },
      { from: "packages/harness/src/gc/a.ts", to: DRIVE, line: 4 },
      { from: "packages/harness/src/budget/a.ts", to: DO_ITEM, line: 5 },
      {
        from: "plugin/shared/a.ts",
        to: "plugin/skills/do-item/SKILL.md",
        line: 6,
      },
    ]);
    expect(findings.map((f) => f.line)).toEqual([2, 3, 4, 5, 6]);
  });

  test("judges a moved skill's scripts like the ones in the plugin", () => {
    const findings = judgeEdges([
      { from: MOVED, to: DRIVE, line: 1 },
      { from: DRIVE, to: MOVED, line: 2 },
      { from: "plugin/shared/a.ts", to: MOVED, line: 3 },
      {
        from: MOVED,
        to: "packages/harness/src/skills/audit/score.ts",
        line: 4,
      },
      { from: "packages/harness/src/skills/run.ts", to: MOVED, line: 5 },
    ]);
    expect(findings.map((f) => f.line)).toEqual([1, 2, 3]);
    expect(findings[1]?.problem).toContain("a script of the decide skill");
  });

  test("keeps the retiring group apart in both directions", () => {
    const retiring = "plugin/skills/steward/scripts/a.ts";
    expect(judgeEdges([{ from: retiring, to: DRIVE, line: 1 }])).toHaveLength(
      1,
    );
    expect(judgeEdges([{ from: DRIVE, to: retiring, line: 1 }])).toHaveLength(
      1,
    );
  });
});

describe("the group table", () => {
  test("flags a skill the table lists in more than one group", () => {
    const [finding, ...rest] = duplicateMembers({
      one: ["x", "y"],
      two: ["y", "z"],
      three: ["x"],
    });
    expect(rest).toHaveLength(1);
    expect(finding?.problem).toContain("both the one and two groups");
    expect(duplicateMembers(SKILL_GROUPS)).toEqual([]);
  });

  test("orders findings by code unit, not the host's locale", () => {
    const findings = unnamedSkills([
      "plugin/skills/a/scripts/x.ts",
      "plugin/skills/Z/scripts/x.ts",
    ]);
    expect(findings.map((finding) => finding.file)).toEqual([
      "plugin/skills/Z/scripts",
      "plugin/skills/a/scripts",
    ]);
  });

  test("flags a skill with scripts/ that no group names", () => {
    const [finding] = unnamedSkills([
      DRIVE,
      "plugin/skills/brand-new/scripts/x.ts",
      "plugin/skills/brand-new/SKILL.md",
    ]);
    expect(finding?.file).toBe("plugin/skills/brand-new/scripts");
    expect(
      unnamedSkills([DRIVE, "plugin/skills/github-actions/SKILL.md"]),
    ).toEqual([]);
    expect(
      unnamedSkills(["packages/harness/src/skills/brand-new/x.ts", MOVED]).map(
        (found) => found.file,
      ),
    ).toEqual(["packages/harness/src/skills/brand-new"]);
  });
});

describe("the check", () => {
  test("passes a tree whose groups meet only through shared code", () => {
    const dir = scratch({
      [DRIVE]:
        'import { s } from "../../../shared/s.ts";\nexport const a = s;\n',
      [DO_ITEM]:
        'import { s } from "../../../shared/s.ts";\nexport const b = s;\n',
      "plugin/shared/s.ts": "export const s = 1;\n",
    });
    expect(checkSkillGroups(dir)).toBe(0);
  });

  test("fails on a cross-group import, a hidden one, and an unnamed skill", () => {
    for (const files of [
      { [DRIVE]: IMPORT_DO_ITEM, [DO_ITEM]: "export const b = 1;\n" },
      {
        [DRIVE]:
          "export const a = await import(`../../../../../plugin/skills/do-item/scripts/b.ts`);\n",
        [DO_ITEM]: "export const b = 1;\n",
      },
      {
        "plugin/shared/a.ts":
          'import { b } from "../skills/do-item/scripts/b.ts";\nexport const a = b;\n',
        [DO_ITEM]: "export const b = 1;\n",
      },
      {
        "plugin/shared/__tests__/a.test.ts":
          'import { f } from "../../skills/do-item/__tests__/fixtures.ts";\nexport const g = f;\n',
        "plugin/skills/do-item/__tests__/fixtures.ts": "export const f = 1;\n",
      },
      {
        [DRIVE]:
          'import { b } from "../../../../../plugin/skills/do-item/scripts/b.js";\nexport const a = b;\n',
        [DO_ITEM]: "export const b = 1;\n",
      },
      { "plugin/skills/brand-new/scripts/x.ts": "export const x = 1;\n" },
    ])
      expect(checkSkillGroups(scratch(files))).toBe(1);
  });

  test("cannot check a tree with a linked source file", () => {
    const dir = scratch({ [DO_ITEM]: "export const b = 1;\n" });
    symlinkSync(
      join(dir, DO_ITEM),
      join(dir, "plugin/skills/do-item/scripts/l.ts"),
    );
    expect(checkSkillGroups(dir)).toBe(2);
  });

  test("passes this repository", () => {
    expect(checkSkillGroups(root)).toBe(0);
  });
});
