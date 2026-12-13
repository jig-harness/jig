import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModules } from "../scripts/lib/criteria.ts";
import {
  mergePartials,
  parseRecord,
  renderDraft,
} from "../scripts/lib/record.ts";
import {
  sliceDraftForSurveys,
  sliceDraftText,
  SURVEY_SLICES,
} from "../scripts/lib/slice.ts";
import { main as recordMain } from "../scripts/record.ts";

function buildFullDraft(): string {
  const modules = loadModules();
  return (
    "# snapshot: /tmp/example-snapshot\n" +
    renderDraft({
      modules,
      decided: new Map(),
      hints: new Map(),
      prior: null,
      pluginVersion: "0.20.0",
      date: "2026-10-12",
      commit: "0123456789abcdef0123456789abcdef01234567",
    })
  );
}

describe("audit draft module slicing", () => {
  test("slices a full draft into 4 disjoint survey slices covering all modules", () => {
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

    // All criteria across M0..M16 are covered exactly once, and total bytes across
    // 4 slices is ~1x full draft rather than 4x.
    const allCriteria = modules.flatMap((m) => m.criteria.map((c) => c.key));
    expect(seenKeys.size).toBe(allCriteria.length);
    expect(totalSliceBytes).toBeLessThan(fullBytes * 1.2);
  });

  test("scored sliced drafts merge cleanly back into the full draft", () => {
    const fullText = buildFullDraft();
    const fullRecord = parseRecord(fullText, "full.yaml");
    const m0Slice = sliceDraftText(fullText, ["M0"], "full.yaml");
    const firstKey =
      [...parseRecord(m0Slice, "m0.yaml").criteria.keys()][0] ?? "";
    expect(firstKey).not.toBe("");
    const scoredSlice = m0Slice
      .replace("score: null", "score: mechanical")
      .replace("evidence: null", 'evidence: "AGENTS.md:1"');

    const merged = mergePartials(fullRecord, [
      {
        path: "survey-01.yaml",
        record: parseRecord(scoredSlice, "survey-01.yaml"),
      },
    ]);
    expect(merged.problems).toEqual([]);
    expect(merged.answers.get(firstKey)).toEqual({
      score: "mechanical",
      evidence: "AGENTS.md:1",
    });
  });

  test("record.ts slice --surveys writes the 4 survey files", () => {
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
