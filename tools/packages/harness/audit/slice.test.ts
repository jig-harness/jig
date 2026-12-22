import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadModules,
  type Rung,
} from "../../../../packages/harness/src/skills/audit/lib/criteria.ts";
import {
  type AuditRecord,
  parseRecord,
  renderDraft,
} from "../../../../packages/harness/src/skills/audit/lib/record.ts";
import {
  sliceDraftForSurveys,
  sliceDraftText,
  SURVEY_SLICES,
} from "../../../../packages/harness/src/skills/audit/lib/slice.ts";
import { main as recordMain } from "../../../../packages/harness/src/skills/audit/record.ts";

function buildFullDraft(
  opts: { prior?: AuditRecord; ceilings?: ReadonlyMap<string, Rung> } = {},
): string {
  const modules = loadModules();
  return (
    "# snapshot: /tmp/example-snapshot\n" +
    renderDraft({
      modules,
      decided: new Map(),
      hints: new Map(),
      ...(opts.ceilings === undefined ? {} : { ceilings: opts.ceilings }),
      prior: opts.prior ?? null,
      pluginVersion: "0.20.0",
      date: "2026-10-12",
      commit: "0123456789abcdef0123456789abcdef01234567",
    })
  );
}

/** The first M0 criterion a full draft carries. */
function firstM0Key(fullText: string): string {
  const modules = loadModules();
  const m0 = new Set(
    (modules.find((m) => m.module === "M0")?.criteria ?? []).map((c) => c.key),
  );
  const key = [...parseRecord(fullText, "full.yaml").criteria.keys()].find(
    (k) => m0.has(k),
  );
  if (key === undefined) throw new Error("the draft carries no M0 criterion");
  return key;
}

describe("audit draft module slicing", () => {
  test("slices a full draft into one disjoint survey slice per prompt, covering all modules", () => {
    const modules = loadModules();
    const fullText = buildFullDraft();
    const fullRecord = parseRecord(fullText, "full.yaml");
    const fullBytes = Buffer.byteLength(fullText, "utf8");

    const slices = sliceDraftForSurveys(fullText, "full.yaml");
    expect(slices).toHaveLength(SURVEY_SLICES.length);

    const seenKeys = new Set<string>();
    let totalSliceBytes = 0;
    for (const slice of slices) {
      expect(slice.text).toContain("# snapshot: /tmp/example-snapshot");
      expect(slice.bytes).toBeLessThan(fullBytes);
      totalSliceBytes += slice.bytes;
      const parsed = parseRecord(slice.text, slice.file);
      expect(parsed.commit).toBe(fullRecord.commit);
      expect(parsed.date).toBe(fullRecord.date);
      expect(parsed.plugin_version).toBe(fullRecord.plugin_version);
      const allowed = new Set(slice.modules);
      for (const key of parsed.criteria.keys()) {
        const mod = key.split("/")[0] ?? "";
        expect(allowed.has(mod)).toBe(true);
        expect(seenKeys.has(key)).toBe(false);
        seenKeys.add(key);
      }
    }

    // Every criterion is covered exactly once, and the slices together are
    // about one full draft rather than one copy per slice.
    const allCriteria = modules.flatMap((m) => m.criteria.map((c) => c.key));
    expect(seenKeys.size).toBe(allCriteria.length);
    expect(totalSliceBytes).toBeLessThan(fullBytes * 1.2);
  });

  test("fill applies a sliced draft's answers through record.ts, preserving the rest and refusing above the ceiling", () => {
    const scratch = mkdtempSync(join(tmpdir(), "jig-audit-fill-"));
    try {
      const key = firstM0Key(buildFullDraft());
      const prior = parseRecord(
        [
          "version: 1",
          'plugin_version: "0.19.0"',
          'date: "2026-09-01"',
          `commit: "${"0".repeat(40)}"`,
          "criteria:",
          `  ${key}:`,
          "    score: convention",
          '    evidence: "prior evidence"',
        ].join("\n"),
        "prior.yaml",
      );
      const fullText = buildFullDraft({
        prior,
        ceilings: new Map([[key, "convention"]]),
      });
      const draftPath = join(scratch, "draft.yaml");
      const answersPath = join(scratch, "answers.json");
      const outPath = join(scratch, "filled.yaml");
      writeFileSync(draftPath, sliceDraftText(fullText, ["M0"], draftPath));

      writeFileSync(
        answersPath,
        JSON.stringify({
          [key]: { score: "mechanical", evidence: "AGENTS.md:1" },
        }),
      );
      expect(
        recordMain(["fill", draftPath, answersPath, "--into", outPath]),
      ).toBe(1);
      expect(existsSync(outPath)).toBe(false);

      writeFileSync(
        answersPath,
        JSON.stringify({
          [key]: { score: "convention", evidence: "AGENTS.md:1" },
        }),
      );
      expect(
        recordMain(["fill", draftPath, answersPath, "--into", outPath]),
      ).toBe(0);
      const filled = parseRecord(readFileSync(outPath, "utf8"), outPath);
      expect(filled.criteria.get(key)).toMatchObject({
        score: "convention",
        evidence: "AGENTS.md:1",
      });
      for (const [other, entry] of filled.criteria)
        if (other !== key) expect(entry.score).toBeNull();
      expect(filled.commit).toBe(parseRecord(fullText, "full.yaml").commit);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("keeps a decline whose refs stay in the slice and drops one from another module", () => {
    const key = firstM0Key(buildFullDraft());
    const prior = parseRecord(
      [
        "version: 1",
        'plugin_version: "0.19.0"',
        'date: "2026-09-01"',
        `commit: "${"0".repeat(40)}"`,
        "criteria:",
        `  ${key}:`,
        "    score: convention",
        '    evidence: "prior evidence"',
        "declined:",
        `  - refs: [${key}]`,
        '    reason: "kept in the M0 slice"',
        '    revisit_when: "the surface changes"',
        "  - refs: [M4/a-docs-criterion]",
        '    reason: "another module owns this"',
        '    revisit_when: "the surface changes"',
      ].join("\n"),
      "prior.yaml",
    );
    const sliced = sliceDraftText(
      buildFullDraft({ prior }),
      ["M0"],
      "draft.yaml",
    );
    const parsed = parseRecord(sliced, "draft.yaml");
    expect(parsed.declined.map((d) => d.reason)).toEqual([
      "kept in the M0 slice",
    ]);
  });

  test("refuses a criteria layout the line slicer cannot see", () => {
    const key = firstM0Key(buildFullDraft());
    const full = buildFullDraft();
    const flow = full.replace(
      /^criteria:\n[\s\S]*?^declined:/m,
      `criteria: { ${key}: { score: null, evidence: null } }\ndeclined:`,
    );
    expect(() => sliceDraftText(flow, ["M0"], "flow.yaml")).toThrow(
      /unsupported draft layout/,
    );
  });

  test("each survey slice owns exactly the modules its prompt names", () => {
    for (const spec of SURVEY_SLICES) {
      const prompt = readFileSync(
        join(
          import.meta.dir,
          "../../../../plugin/skills/audit/references",
          "survey-prompts",
          spec.prompt,
        ),
        "utf8",
      );
      const stated = /Your modules[^:]*:\s*([^.\n]+)\./.exec(prompt)?.[1] ?? "";
      const modules = stated
        .split(/[,\s]+/)
        .filter((m) => /^M\d+$/.test(m))
        .sort();
      expect(modules).toEqual([...spec.modules].sort());
    }
  });

  test("record.ts slice --surveys writes one file per survey prompt", () => {
    const scratch = mkdtempSync(join(tmpdir(), "jig-audit-slice-"));
    try {
      const draftPath = join(scratch, "draft.yaml");
      const surveyDir = join(scratch, "surveys");
      writeFileSync(draftPath, buildFullDraft());
      const code = recordMain([
        "slice",
        draftPath,
        "--surveys",
        surveyDir,
        "--json",
      ]);
      expect(code).toBe(0);
      for (const spec of SURVEY_SLICES) {
        const content = readFileSync(join(surveyDir, spec.file), "utf8");
        const parsed = parseRecord(content, spec.file);
        expect(parsed.criteria.size).toBeGreaterThan(0);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
