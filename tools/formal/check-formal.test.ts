import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  axiomCheckSource,
  checkFormal,
  checkProofDependencies,
  findProofPlaceholders,
  findLake,
  formatVectorsJson,
  stripLeanProse,
} from "./check-formal.ts";

const lake = findLake();

/** The proof-dependency tests below compile Lean projects, so they skip where
    Lean 4 is not installed. `JIG_REQUIRE_LEAN=1` marks a run that installs it,
    where a missing toolchain fails instead of skipping; the gate set's test legs
    skip them and the Lean-equipped CI job runs them. */
if (lake === null && process.env.JIG_REQUIRE_LEAN === "1")
  test("a Lean 4 toolchain is available", () => {
    throw new Error(
      "the proof-dependency checks need Lean 4 and found no lake; JIG_REQUIRE_LEAN=1 makes a missing toolchain fail instead of skipping",
    );
  });

/** A minimal Lake project built with `lake`, whose `Main` executable root
    holds `theorem`, and whose library module `Lib.Deep` is clean: the
    dependency check reads the compiled constants of both. Without `lake`
    the check itself cannot run, so the tests over it skip. */
function builtLeanProject(
  lakeBin: string,
  theorem: string,
  entries = '[⟨`ok, `expected, [], [], [⟨"case", "replay", "mutation killed before and after"⟩]⟩]',
  expected = "True",
): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-formal-axioms-"));
  try {
    writeFileSync(
      join(dir, "lakefile.toml"),
      'name = "axiom-check"\nversion = "0.0.0"\nbuildDir = "build"\ndefaultTargets = ["vectors"]\n\n[[lean_lib]]\nname = "Lib"\n\n[[lean_exe]]\nname = "vectors"\nroot = "Main"\n',
    );
    copyFileSync(
      join(import.meta.dir, "..", "..", "formal", "lean-toolchain"),
      join(dir, "lean-toolchain"),
    );
    mkdirSync(join(dir, "Lib"), { recursive: true });
    writeFileSync(
      join(dir, "Lib", "Deep.lean"),
      "theorem ok : True := trivial\ndef statement : Prop := True\n",
    );
    writeFileSync(
      join(dir, "Main.lean"),
      `import Lib.Deep\nimport Lib.Obligations\n\ndef main : IO Unit := IO.println "ok"\n\n${theorem}\n`,
    );
    copyFileSync(
      join(import.meta.dir, "../../formal/JigFormal/Obligation.lean"),
      join(dir, "Lib", "Obligation.lean"),
    );
    writeFileSync(
      join(dir, "Lib", "Obligations.lean"),
      `import Lib.Obligation
import Lib.Deep
def expected : Prop := ${expected}
def obligations : List Obligation := ${entries}
`,
    );
    const build = spawnSync(lakeBin, ["build"], {
      cwd: dir,
      encoding: "utf8",
    });
    if (build.status !== 0) {
      throw new Error(
        `lake build exited ${build.status}: ${build.stdout ?? ""}${build.stderr ?? ""}`,
      );
    }
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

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

  const entry = "[⟨`registered, `expected, [], [], []⟩]";
  const clean = "theorem registered : True := trivial";
  for (const [diagnostic, declarations, register, expected] of [
    [
      "registered has changed type",
      "theorem registered : True ∧ True := ⟨trivial, trivial⟩",
      entry,
      "True",
    ],
    [
      "missing proof obligation registered",
      "theorem renamed : True := trivial",
      entry,
      "True",
    ],
    ["changed dependencies", "theorem registered : True := ok", entry, "True"],
    [
      "changed dependencies, got []",
      clean,
      "[⟨`registered, `expected, [], [`ok], []⟩]",
      "True",
    ],
    [
      "changed dependencies, got",
      "theorem helper : statement := trivial\ntheorem registered : statement := helper",
      "[⟨`registered, `expected, [], [`helper], []⟩]",
      "statement",
    ],
    ["proof obligation register is empty", clean, "[]", "True"],
    ...["unknownAxiom", "ok"].map(
      (name) =>
        [
          `invalid allowed axiom ${name}`,
          clean,
          `[⟨\`registered, \`expected, [\`${name}], [], []⟩]`,
          "True",
        ] as const,
    ),
    ...[0, 1, 2].map((index) => {
      const fields = ["case", "replay", "mutation"];
      fields[index] = "\u00a0";
      return [
        "lacks retirement evidence",
        clean,
        `[⟨\`registered, \`expected, [], [], [⟨${fields.map((field) => JSON.stringify(field)).join(", ")}⟩]⟩]`,
        "True",
      ] as const;
    }),
  ] as const) {
    test.skipIf(lake === null)(
      `compiled register rejects: ${diagnostic}`,
      () => {
        if (lake === null) return;
        const dir = builtLeanProject(lake, declarations, register, expected);
        try {
          const result = Bun.spawnSync(
            [
              process.execPath,
              "-e",
              `
          import { checkProofDependencies } from "./check-formal.ts";
          process.exit(checkProofDependencies(process.argv[1], process.argv[2], process.env));
        `,
              lake,
              dir,
            ],
            { cwd: import.meta.dir, timeout: 45_000 },
          );
          expectSpawnExit(result, 1);
          expect(result.stdout.toString() + result.stderr.toString()).toContain(
            diagnostic,
          );
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      60_000,
    );
  }

  test.skipIf(lake === null)(
    "the formal gate rejects a transitive unapproved standard axiom",
    () => {
      if (lake === null) return;
      const root = mkdtempSync(join(tmpdir(), "jig-formal-gate-"));
      const project = builtLeanProject(
        lake,
        "theorem helper : True := Eq.mp (propext Iff.rfl) trivial\ntheorem registered : True := helper",
        "[⟨`registered, `expected, [], [`helper], []⟩]",
      );
      try {
        renameSync(project, join(root, "formal"));
        const result = Bun.spawnSync(
          [process.execPath, join(import.meta.dir, "check-formal.ts"), root],
          { env: { ...process.env, JIG_REQUIRE_LEAN: "1" }, timeout: 45_000 },
        );
        expectSpawnExit(result, 1);
        expect(result.stderr.toString() + result.stdout.toString()).toContain(
          "registered uses unapproved axiom propext",
        );
      } finally {
        rmSync(project, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test("compiler diagnostics alone do not classify a proof violation", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-formal-diagnostic-"));
    try {
      const failingLake = join(dir, "lake");
      writeFileSync(
        failingLake,
        `#!${process.execPath}\nconsole.error("[proof-obligation] the sorryAx axiom");\nprocess.exit(1);\n`,
        { mode: 0o700 },
      );
      expect(checkProofDependencies(failingLake, dir, process.env)).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(lake === null)(
    "passes a clean proof in a module outside the library prefix",
    () => {
      if (lake === null) return;
      const dir = builtLeanProject(lake, "theorem clean : True := trivial");
      try {
        expect(checkProofDependencies(lake, dir, process.env)).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(lake === null)(
    "fails a `«sorryAx»` proof in a module outside the library prefix",
    () => {
      if (lake === null) return;
      const dir = builtLeanProject(
        lake,
        "theorem bad : False := «sorryAx» False true",
      );
      try {
        expect(checkProofDependencies(lake, dir, process.env)).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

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
