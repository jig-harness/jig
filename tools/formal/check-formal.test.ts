import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  axiomCheckSource,
  checkFormal,
  findProofPlaceholders,
  formatVectorsJson,
  stripLeanProse,
} from "./check-formal.ts";

describe("tools/formal/check-formal", () => {
  test("detects sorry and axiom placeholders in Lean files and ignores .lake", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-test-"));
    try {
      mkdirSync(join(dir, ".lake"), { recursive: true });
      mkdirSync(join(dir, "Mod"), { recursive: true });
      writeFileSync(
        join(dir, ".lake", "Ignored.lean"),
        "theorem x : True := sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "Clean.lean"),
        "theorem ok : True := trivial\n",
      );
      expect(findProofPlaceholders(dir)).toEqual([]);

      writeFileSync(
        join(dir, "Mod", "BadSorry.lean"),
        "theorem bad : True := by\n  sorry\n",
      );
      writeFileSync(join(dir, "Mod", "BadAxiom.lean"), "axiom cheat : False\n");
      writeFileSync(
        join(dir, "Mod", "BadAdmit.lean"),
        "theorem bad : False := by admit\n",
      );
      writeFileSync(
        join(dir, "Mod", "BadSorryAx.lean"),
        "theorem bad : False := sorryAx False true\n",
      );
      writeFileSync(
        join(dir, "Mod", "InlineSorry.lean"),
        "theorem bad : True := by sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "Prose.lean"),
        "/-- Never leave a `sorry` or an `axiom` behind. -/\n-- not sorry at all\ntheorem ok : True := trivial\n",
      );
      writeFileSync(
        join(dir, "Mod", "GluedBlockComment.lean"),
        "theorem bad : False := by/- comment -/sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "GluedNestedComment.lean"),
        "theorem bad : False := by/- outer /- inner -/ still -/sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "CharLiteralBare.lean"),
        "def q : Char := '\"'\ntheorem bad : False := by sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "CharLiteralEscaped.lean"),
        "def q : Char := '\\\"'\ntheorem bad : False := by sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "InterpolatedSorry.lean"),
        'def s : String := s!"{sorry}"\n',
      );
      writeFileSync(
        join(dir, "Mod", "PrimedIdentifier.lean"),
        "def ok' : Nat := 1\ntheorem bad : False := by sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "PlainStringBraces.lean"),
        'def s : String := "use {sorry} here"\n',
      );
      writeFileSync(
        join(dir, "Mod", "QuotedIdentifierComment.lean"),
        "def «a--b» : Nat := 1\ntheorem bad : False := by sorry\n",
      );
      writeFileSync(
        join(dir, "Mod", "QuotedIdentifierName.lean"),
        "def «sorry» : Nat := 1\n",
      );
      writeFileSync(
        join(dir, "Mod", "RawStringQuote.lean"),
        'def r : String := r"\\"\ntheorem bad : False := by sorry\n',
      );
      expect(findProofPlaceholders(dir)).toEqual([
        join("Mod", "BadAdmit.lean"),
        join("Mod", "BadAxiom.lean"),
        join("Mod", "BadSorry.lean"),
        join("Mod", "BadSorryAx.lean"),
        join("Mod", "CharLiteralBare.lean"),
        join("Mod", "CharLiteralEscaped.lean"),
        join("Mod", "GluedBlockComment.lean"),
        join("Mod", "GluedNestedComment.lean"),
        join("Mod", "InlineSorry.lean"),
        join("Mod", "InterpolatedSorry.lean"),
        join("Mod", "PrimedIdentifier.lean"),
        join("Mod", "QuotedIdentifierComment.lean"),
        join("Mod", "RawStringQuote.lean"),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("imports and checks every module in the proof-dependency check", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-axioms-test-"));
    try {
      writeFileSync(join(dir, "Root.lean"), "import Mod.A\n");
      mkdirSync(join(dir, "Mod"), { recursive: true });
      writeFileSync(
        join(dir, "Mod", "A.lean"),
        "theorem a : True := trivial\n",
      );
      writeFileSync(join(dir, "Mod", "OutsideRoot.lean"), "");
      const source = axiomCheckSource(dir);
      expect(source).toContain("import Mod.A\n");
      expect(source).toContain("import Mod.OutsideRoot\n");
      expect(source).toContain("import Root\n");
      expect(source).toContain('  "Mod.A",\n');
      expect(source).toContain('  "Mod.OutsideRoot",\n');
      expect(source).toContain('  "Root",\n');
      expect(source).toContain("collectAxioms");
      expect(source).toContain("sorryAx");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("blanks every construct to one separator so tokens cannot fuse", () => {
    expect(stripLeanProse("by/- comment -/sorry")).toBe("by sorry");
    expect(stripLeanProse("by/- outer /- inner -/ still -/sorry")).toBe(
      "by sorry",
    );
    expect(stripLeanProse("by-- comment\nsorry")).toBe("by sorry");
    expect(stripLeanProse('by"sorry"sorry')).toBe("by sorry");
    expect(stripLeanProse("'\\\"'sorry")).toBe(" sorry");
    expect(stripLeanProse("'\"'sorry")).toBe(" sorry");
    expect(stripLeanProse("x«a--b»sorry")).toBe("x sorry");
    expect(stripLeanProse('by r"\\"sorry')).toBe("by  sorry");
    expect(stripLeanProse('by s!"{sorry}"')).toBe("by s! sorry ");
    expect(stripLeanProse("ok' sorry")).toBe("ok' sorry");
  });

  test("formats emitted JSON deterministically with trailing newline", () => {
    expect(formatVectorsJson('{"a":1,"b":[2,3]}')).toBe(
      '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}\n',
    );
  });

  test("fails closed (exit 2) when formal/ directory is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-missing-"));
    try {
      expect(checkFormal(dir, { env: { PATH: "", HOME: dir } })).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips with exit 0 when lake is missing and JIG_REQUIRE_LEAN is unset, fails closed when set", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-nolake-"));
    try {
      mkdirSync(join(dir, "formal"), { recursive: true });
      writeFileSync(
        join(dir, "formal", "Clean.lean"),
        "theorem ok : True := trivial\n",
      );
      expect(checkFormal(dir, { env: { PATH: "", HOME: dir } })).toBe(0);
      expect(
        checkFormal(dir, {
          env: { PATH: "", HOME: dir, JIG_REQUIRE_LEAN: "1" },
        }),
      ).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails with exit 1 when a Lean file contains sorry even without lake", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-sorry-"));
    try {
      mkdirSync(join(dir, "formal"), { recursive: true });
      writeFileSync(
        join(dir, "formal", "Bad.lean"),
        "theorem bad : False := by\n  sorry\n",
      );
      expect(checkFormal(dir, { env: { PATH: "", HOME: dir } })).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
