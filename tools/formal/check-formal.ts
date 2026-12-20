// Verifies the Lean 4 formal models under `formal/` and checks (or updates)
// the generated conformance vector suites under `formal/vectors/`.
//
// Exit 0 when all proofs compile with zero `sorry`/`admit`/custom `axiom`
// declarations, the registered obligations hold and the emitted vectors match
// the committed files byte-for-byte.
// Exit 1 when proofs fail, a proof placeholder exists, or vectors are stale.
// Exit 2 when `lake` is missing under `JIG_REQUIRE_LEAN=1` (CI), an input
// cannot be read, or a required child (Lean, the vector generator, Biome)
// cannot run. Without `JIG_REQUIRE_LEAN=1`, a missing `lake` skips with a
// warning so contributors without `elan` can still run `bun run gates`.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { couldNotCheck } from "../../lib/findings.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";

const RULE = "formal-proofs";
const VECTOR_SUITES = [
  { name: "delegated-merge", path: "formal/vectors/delegated-merge.json" },
  { name: "drive-pr-lease", path: "formal/vectors/drive-pr-lease.json" },
  { name: "hub-admission", path: "formal/vectors/hub-admission.json" },
  { name: "hub-revocation", path: "formal/vectors/hub-revocation.json" },
] as const;
const DEFAULT_VECTORS_REL = VECTOR_SUITES[0].path;
const BUILD_DEADLINE_MS = 15 * 60_000;
const EMIT_DEADLINE_MS = 2 * 60_000;
const FORMAT_DEADLINE_MS = 60_000;
/** Every spelling of an unproved proof: `sorry` and its `admit` synonym, an
    `axiom` declaration, and `sorryAx`, the axiom `sorry` compiles to. A
    token scan sees only these names, so each spelling it must catch is one
    entry here. */
const PLACEHOLDERS = new Set(["admit", "axiom", "sorry", "sorryAx"]);
const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_']*/gu;
const IDENTIFIER_START = /[\p{L}_]/u;
const IDENTIFIER_PART = /[\p{L}\p{N}_'!?]/u;

/** Lean spelling of an interpolated string's prefix: its braces hold code,
    so what they contain is read rather than blanked. */
const INTERPOLATORS = new Set(["s!", "m!", "f!"]);

/** One span of Lean source: its text, and whether the placeholder scan
    reads it as code. Every construct the scan must skip is its own span,
    so it is never read as an identifier. */
type LeanSpan = { text: string; code: boolean };

/** What a blanked construct leaves behind. Lean treats a comment as
    whitespace, so the blanked source keeps a separator too: without one the
    tokens on either side fuse, and `by/- c -/sorry` reads as the single
    identifier `bysorry` rather than the placeholder it names. */
const PROSE_SEPARATOR = " ";

/** The width in code units of the code point at `index`, so a surrogate
    pair is not split into two spans. */
function codePointWidth(source: string, index: number): number {
  return (source.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

/** One line comment, ending before the newline: Lean's own line comments do
    not nest. */
function skipLineComment(source: string, start: number): number {
  const end = source.indexOf("\n", start + 2);
  return end === -1 ? source.length : end + 1;
}

/** One block comment; Lean's block comments nest, so count `/-` and `-/`. */
function skipBlockComment(source: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < source.length) {
    const pair = source.slice(i, i + 2);
    if (pair === "/-") depth += 1;
    else if (pair === "-/") depth -= 1;
    if (depth === 0) return i + 2;
    i += pair === "/-" || pair === "-/" ? 2 : 1;
  }
  return source.length;
}

/** The index just past one comment starting at `start`, or null when none
    starts there. */
function skipComment(source: string, start: number): number | null {
  const pair = source.slice(start, start + 2);
  if (pair === "/-") return skipBlockComment(source, start);
  if (pair === "--") return skipLineComment(source, start);
  return null;
}

/** The index just past one escape sequence, or past the backslash when
    nothing follows it. Lean spells the numeric escapes `\xHH` and `\uHHHH`;
    another escape is the backslash and the one code point after it. */
function skipEscape(source: string, start: number): number {
  const marker = source[start + 1];
  const width = marker === "x" ? 2 : marker === "u" ? 4 : 0;
  if (width > 0) {
    const hex = source.slice(start + 2, start + 2 + width);
    if (hex.length === width && /^[0-9a-fA-F]+$/.test(hex)) {
      return start + 2 + width;
    }
  }
  return start + 1 + codePointWidth(source, start + 1);
}

/** The index just past a character literal opening at `start`, or null when
    the apostrophe does not open one. An apostrophe continues a Lean
    identifier (`h'`), and one that never closes is code as Lean's own lexer
    would reject the file: reading either as a literal would consume the code
    that follows it, and the placeholder there with it. */
function skipCharLiteral(source: string, start: number): number | null {
  let i = start + 1;
  if (i >= source.length || source[i] === "\n" || source[i] === "\r") {
    return null;
  }
  i =
    source[i] === "\\" ? skipEscape(source, i) : i + codePointWidth(source, i);
  return source[i] === "'" ? i + 1 : null;
}

/** One quoted identifier, ending past its closing `»` or at the end of its
    line when the file has none. Its contents may hold every quote
    character, so reading them as code would open a string or a character
    literal inside the name. */
function skipQuotedIdentifier(source: string, start: number): number {
  const end = source.indexOf("»", start + 1);
  if (end !== -1) return end + 1;
  const newline = source.indexOf("\n", start + 1);
  return newline === -1 ? source.length : newline;
}

/** One raw string literal (`r"..."`, `r#"..."#`), whose opening `#` run its
    closing quote repeats. It takes no escapes, so a quote after a backslash
    still ends it: scanning it as an ordinary string would read past its end
    and blank the code that follows. */
function skipRawString(source: string, start: number): number {
  let i = start + 1;
  let hashes = 0;
  while (source[i] === "#") {
    hashes += 1;
    i += 1;
  }
  const closing = `"${"#".repeat(hashes)}`;
  const end = source.indexOf(closing, i + 1);
  return end === -1 ? source.length : end + closing.length;
}

/** One string literal, ending past its closing quote or at end of input.
    An interpolated string's `{...}` holds code, so it is scanned as code:
    blanking it would hide the placeholder that code names. */
function scanString(
  source: string,
  start: number,
  spans: LeanSpan[],
  interpolated: boolean,
): number {
  let i = start + 1;
  let proseStart = start;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      i = skipEscape(source, i);
      continue;
    }
    if (char === '"') {
      i += 1;
      break;
    }
    if (interpolated && char === "{") {
      spans.push({ text: source.slice(proseStart, i + 1), code: false });
      i = scanCode(source, i + 1, spans, true);
      if (i < source.length) i += 1;
      proseStart = i - 1;
      continue;
    }
    i += codePointWidth(source, i);
  }
  spans.push({ text: source.slice(proseStart, i), code: false });
  return i;
}

/** One construct the scan reads: where it ends, and whether it is prose
    the scan blanks rather than a code identifier it keeps reading. */
type LeanConstruct = { end: number; prose: boolean };

/** Push one prose span, first flushing the code run before it. */
function emitProse(
  source: string,
  start: number,
  end: number,
  spans: LeanSpan[],
  flush: (end: number) => void,
): LeanConstruct {
  flush(start);
  spans.push({ text: source.slice(start, end), code: false });
  return { end, prose: true };
}

/** One identifier, or null when the code point at `start` does not start
    one; an `r` before `#`-quoted quotes is a raw string and an interpolator
    prefix before quotes an interpolated string, so each is scanned with the
    identifier that spells it. */
function scanIdentifier(
  source: string,
  start: number,
  spans: LeanSpan[],
  flush: (end: number) => void,
): LeanConstruct | null {
  const first = source[start];
  if (first === undefined || !IDENTIFIER_START.test(first)) return null;
  let end = start + codePointWidth(source, start);
  while (end < source.length) {
    const next = source[end];
    if (next === undefined || !IDENTIFIER_PART.test(next)) break;
    end += codePointWidth(source, end);
  }
  const word = source.slice(start, end);
  if (word === "r" && (source[end] === '"' || source[end] === "#")) {
    return emitProse(source, start, skipRawString(source, start), spans, flush);
  }
  if (INTERPOLATORS.has(word) && source[end] === '"') {
    flush(end);
    return { end: scanString(source, end, spans, true), prose: true };
  }
  return { end, prose: false };
}

/** The construct opening at `start`, or null when the code point there
    opens none. Every construct the placeholder scan must not read is one
    alternative here, so adding one cannot leave the run's code path to
    half-read it. */
function scanConstruct(
  source: string,
  start: number,
  spans: LeanSpan[],
  flush: (end: number) => void,
): LeanConstruct | null {
  const comment = skipComment(source, start);
  if (comment !== null) {
    return emitProse(source, start, comment, spans, flush);
  }
  if (source[start] === '"') {
    flush(start);
    return { end: scanString(source, start, spans, false), prose: true };
  }
  if (source[start] === "'") {
    const end = skipCharLiteral(source, start);
    return end === null ? null : emitProse(source, start, end, spans, flush);
  }
  if (source[start] === "«") {
    return emitProse(
      source,
      start,
      skipQuotedIdentifier(source, start),
      spans,
      flush,
    );
  }
  return scanIdentifier(source, start, spans, flush);
}

/** One interpolation delimiter: a `{` opens a nested block, and a `}` either
    closes one or, at depth zero, the interpolation itself. Null when the
    code point is neither. */
function stepInterpolation(
  source: string,
  index: number,
  braces: number,
): { index: number; braces: number; closed: boolean } | null {
  if (source[index] === "{") {
    return { index: index + 1, braces: braces + 1, closed: false };
  }
  if (source[index] !== "}") return null;
  if (braces > 0)
    return { index: index + 1, braces: braces - 1, closed: false };
  return { index, braces, closed: true };
}

/** One run of Lean code, appending its spans; every construct the
    placeholder scan must not read is skipped whole, so the scan sees only
    identifiers. With `insideInterpolation` set, the run ends before the `}`
    that closes the interpolation, counting the braces a nested block opens,
    and the caller consumes that `}`. */
function scanCode(
  source: string,
  start: number,
  spans: LeanSpan[],
  insideInterpolation: boolean,
): number {
  let i = start;
  let codeStart = start;
  let braces = 0;
  const flush = (end: number) => {
    if (end > codeStart) {
      spans.push({ text: source.slice(codeStart, end), code: true });
    }
  };
  while (i < source.length) {
    if (insideInterpolation) {
      const step = stepInterpolation(source, i, braces);
      if (step !== null) {
        if (step.closed) {
          flush(i);
          return i;
        }
        braces = step.braces;
        i = step.index;
        continue;
      }
    }
    const construct = scanConstruct(source, i, spans, flush);
    if (construct !== null) {
      i = construct.end;
      if (construct.prose) codeStart = i;
      continue;
    }
    i += codePointWidth(source, i);
  }
  flush(i);
  return i;
}

/** Lean source with every construct the placeholder scan must not read
    blanked to one separator: line and block comments, ordinary,
    interpolated and raw string literals, character literals, and quoted
    identifiers. Prose and a docstring's example never read as a placeholder
    the proof still uses, a placeholder glued to a comment still does, and a
    quote inside one construct never opens another. Every construct is
    recognized by one lexer that skips it whole, so a construct Lean's own
    lexer reads cannot be half-consumed into the code around it. */
export function stripLeanProse(source: string): string {
  const spans: LeanSpan[] = [];
  scanCode(source, 0, spans, false);
  return spans
    .map((span) => (span.code ? span.text : PROSE_SEPARATOR))
    .join("");
}

export function findLake(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromPath = Bun.which("lake", { PATH: env.PATH ?? "" });
  if (fromPath !== null) return fromPath;
  const home = env.HOME ?? homedir();
  const elanLake = join(home, ".elan", "bin", "lake");
  return existsSync(elanLake) ? elanLake : null;
}

function listLeanFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== ".lake") results.push(...listLeanFiles(full));
    } else if (entry.name.endsWith(".lean")) {
      results.push(full);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

/** The Lake target a source file declares: its path, without the `.lean`. */
function moduleNameOf(formalDir: string, file: string): string {
  return relative(formalDir, file)
    .replace(/\.lean$/, "")
    .split(/[\\/]/)
    .join(".");
}

export function findProofPlaceholders(formalDir: string): string[] {
  return listLeanFiles(formalDir)
    .filter((file) =>
      stripLeanProse(readFileSync(file, "utf8"))
        .match(IDENTIFIER)
        ?.some((token) => PLACEHOLDERS.has(token)),
    )
    .map((file) => relative(formalDir, file));
}

/** The vectors as this repository's formatter writes them, or null when that
    formatter cannot run: the committed file is Biome's output, so a fallback
    that skipped it would call a fresh file stale or a stale one fresh. */
export function formatVectorsJson(
  raw: string,
  absRoot?: string,
  env: Record<string, string | undefined> = process.env,
  fileRel: string = DEFAULT_VECTORS_REL,
): string | null {
  const parsed: unknown = JSON.parse(raw);
  const pretty = `${JSON.stringify(parsed, null, 2)}\n`;
  if (absRoot === undefined) return pretty;
  const biomeBin = join(
    absRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "biome.cmd" : "biome",
  );
  if (!existsSync(biomeBin)) return null;
  const formatted = spawnSync(
    biomeBin,
    ["format", "--stdin-file-path", fileRel],
    {
      cwd: absRoot,
      env: withoutLeakyGitEnv(env),
      input: pretty,
      encoding: "utf8",
      timeout: FORMAT_DEADLINE_MS,
    },
  );
  return formatted.status === 0 && formatted.stdout ? formatted.stdout : null;
}

type EmitResult = { ok: true; json: string } | { ok: false; code: number };

/** `source` as a Lean string literal. A module name carries neither a
    backslash nor a double quote, and escaping both keeps the literal
    well-formed whatever the file names hold. */
function leanStringLiteral(source: string): string {
  return `"${source.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The Lean program the proof-dependency check compiles, once its imports
    of every discovered module are prepended, over those modules' names: a
    declaration that depends on the `sorryAx` axiom is an unproved proof.
    `sorry`, `admit` and a direct `sorryAx` all compile to that axiom, and a
    quoted identifier such as `«sorryAx»` resolves to the same constant, so
    the check reads the compiled dependencies rather than how the source
    spells it. The list is every discovered module, not the ones whose name
    carries a prefix: the vector generator's root `Main` is a proof module
    like any other, and a filter would leave its unproved theorems unchecked. */
function axiomCheckProgram(modules: string[]): string {
  const listed = modules
    .map((name) => `  ${leanStringLiteral(name)},`)
    .join("\n");
  return `import Lean.Elab.Command
import Lean.Util.CollectAxioms
import Lean.Util.FoldConsts

open Lean

/-- Every module the check imports, so a constant from Lean or a package
    reached through them is skipped. -/
def projectModules : List String := [
${listed}
]

`;
}

/** The Lake targets of every discovered source, in path order. */
function moduleNamesOf(formalDir: string): string[] {
  return listLeanFiles(formalDir).map((file) => moduleNameOf(formalDir, file));
}

// Reserved by the generated Lean checker for a confirmed proof violation.
const PROOF_VIOLATION_EXIT = 42;

/** The dependency-check source: an import of every discovered module, so a
    proof outside the root's import graph is checked too, then the check
    itself. */
export function axiomCheckSource(formalDir: string): string {
  const modules = moduleNamesOf(formalDir);
  const imports = modules.map((name) => `import ${name}`).join("\n");
  const checks = readFileSync(
    join(import.meta.dir, "CheckObligations.lean"),
    "utf8",
  );
  return `${imports}\n\n${axiomCheckProgram(modules)}\ndef violationExitCode : UInt8 := ${PROOF_VIOLATION_EXIT}\n${checks}\nrun_cmd checkObligations\n`;
}

/** Compile the dependency check and fail the gate when a discovered
    module's proof depends on `sorryAx` or violates a registered obligation. */
export function checkProofDependencies(
  lake: string,
  formalDir: string,
  env: Record<string, string | undefined>,
): number {
  const dir = mkdtempSync(join(tmpdir(), "jig-formal-axioms-"));
  try {
    const file = join(dir, "Axioms.lean");
    try {
      writeFileSync(file, axiomCheckSource(formalDir));
    } catch (error) {
      return couldNotCheck(
        RULE,
        `cannot prepare the proof check: ${error}`,
        env,
      );
    }
    const violationFile = join(dir, "violation.txt");
    const checked = spawnSync(lake, ["env", "lean", file], {
      cwd: formalDir,
      env: { ...env, JIG_PROOF_VIOLATION_FILE: violationFile },
      encoding: "utf8",
      timeout: BUILD_DEADLINE_MS,
    });
    if (checked.status === 0) return 0;
    if (checked.stderr) process.stderr.write(checked.stderr);
    if (checked.stdout) process.stdout.write(checked.stdout);
    if (
      (checked.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
    ) {
      return couldNotCheck(
        RULE,
        `the proof-dependency check exceeded ${BUILD_DEADLINE_MS / 60_000} minutes`,
        env,
      );
    }
    if (checked.status === PROOF_VIOLATION_EXIT && existsSync(violationFile)) {
      console.error(readFileSync(violationFile, "utf8"));
      return 1;
    }
    return couldNotCheck(RULE, "the proof-dependency check could not run", env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run both builds; `0` means every proof source compiled. */
function runBuilds(
  lake: string,
  formalDir: string,
  env: Record<string, string | undefined>,
): number {
  // `lake build` compiles the configured default targets, the vector
  // executable among them. Building every discovered source as its own target
  // as well covers a proof outside their import graph, which the default
  // targets alone would never compile: it would pass the scan and the build
  // while still being unchecked.
  const targets = moduleNamesOf(formalDir);
  for (const args of [["build"], ["build", ...targets]]) {
    const build = spawnSync(lake, args, {
      cwd: formalDir,
      env,
      encoding: "utf8",
      timeout: BUILD_DEADLINE_MS,
    });
    if (build.status === 0) continue;
    if (build.stderr) process.stderr.write(build.stderr);
    if (build.stdout) process.stdout.write(build.stdout);
    console.error(
      (build.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
        ? `${RULE}: lake build exceeded ${BUILD_DEADLINE_MS / 60_000} minutes in formal/`
        : `${RULE}: lake build failed in formal/`,
    );
    return 1;
  }
  return 0;
}

/** Run the built generator for one vector suite and format what it emits. */
function emitVectors(
  absRoot: string,
  formalDir: string,
  suiteName: string,
  fileRel: string,
  env: Record<string, string | undefined>,
): EmitResult {
  const exeName = process.platform === "win32" ? "vectors.exe" : "vectors";
  const exePath = join(absRoot, ".context", "formal-lake", "bin", exeName);
  if (!existsSync(exePath)) {
    return {
      ok: false,
      code: couldNotCheck(RULE, `missing built executable ${exePath}`, env),
    };
  }

  const emitted = spawnSync(exePath, [suiteName], {
    cwd: formalDir,
    env,
    encoding: "utf8",
    timeout: EMIT_DEADLINE_MS,
  });
  if (emitted.status !== 0) {
    if (emitted.stderr) process.stderr.write(emitted.stderr);
    const timedOut =
      (emitted.error as NodeJS.ErrnoException | undefined)?.code ===
      "ETIMEDOUT";
    return {
      ok: false,
      code: couldNotCheck(
        RULE,
        timedOut
          ? `vector generator exceeded ${EMIT_DEADLINE_MS / 60_000} minutes`
          : `vector generator exited ${emitted.status ?? "null"}`,
        env,
      ),
    };
  }
  const formatted = formatVectorsJson(emitted.stdout, absRoot, env, fileRel);
  if (formatted === null) {
    return {
      ok: false,
      code: couldNotCheck(
        RULE,
        "Biome could not format the vectors (run `bun install` and retry)",
        env,
      ),
    };
  }
  return { ok: true, json: formatted };
}

function compareOrWriteVectors(
  absRoot: string,
  fileRel: string,
  formatted: string,
  write: boolean,
): number {
  const vectorsPath = join(absRoot, fileRel);
  if (write) {
    mkdirSync(dirname(vectorsPath), { recursive: true });
    writeFileSync(vectorsPath, formatted);
    console.log(`${RULE}: wrote ${fileRel}`);
    return 0;
  }
  if (!existsSync(vectorsPath)) {
    console.error(
      `${RULE}: ${fileRel} is missing; run \`bun tools/formal/check-formal.ts --write\``,
    );
    return 1;
  }
  if (readFileSync(vectorsPath, "utf8") !== formatted) {
    console.error(
      `${RULE}: ${fileRel} is stale against formal/ Lean models; run \`bun tools/formal/check-formal.ts --write\``,
    );
    return 1;
  }
  return 0;
}

function syncVectorSuites(
  absRoot: string,
  formalDir: string,
  env: Record<string, string | undefined>,
  write: boolean,
): number {
  const pending: { path: string; json: string }[] = [];
  for (const suite of VECTOR_SUITES) {
    const emitted = emitVectors(
      absRoot,
      formalDir,
      suite.name,
      suite.path,
      env,
    );
    if (!emitted.ok) return emitted.code;
    pending.push({ path: suite.path, json: emitted.json });
  }
  for (const item of pending) {
    const status = compareOrWriteVectors(absRoot, item.path, item.json, write);
    if (status !== 0) return status;
  }
  if (!write) {
    const names = VECTOR_SUITES.map((s) => s.path).join(", ");
    console.log(
      `${RULE}: OK — Lean 4 proofs compiled with zero placeholders and ${names} are fresh`,
    );
  }
  return 0;
}

export function checkFormal(
  root = ".",
  options: { write?: boolean; env?: Record<string, string | undefined> } = {},
): number {
  const env = options.env ?? process.env;
  const absRoot = resolve(root);
  const formalDir = join(absRoot, "formal");
  if (!existsSync(formalDir)) {
    return couldNotCheck(RULE, `missing ${formalDir}`, env);
  }
  const placeholders = findProofPlaceholders(formalDir);
  if (placeholders.length > 0) {
    console.error(
      `${RULE}: proof placeholder (sorry/admit/axiom) found in: ${placeholders.join(", ")}`,
    );
    return 1;
  }
  const lake = findLake(env);
  if (lake === null) {
    if (options.write) {
      return couldNotCheck(
        RULE,
        "lake not found; --write regenerates the vectors by compiling the models",
        env,
      );
    }
    if (env.JIG_REQUIRE_LEAN === "1") {
      return couldNotCheck(
        RULE,
        "lake not found and JIG_REQUIRE_LEAN=1 requires Lean 4 proof checking",
        env,
      );
    }
    console.log(
      `${RULE}: SKIPPED — lake not installed (set JIG_REQUIRE_LEAN=1 to require; committed vectors still run in bun test)`,
    );
    return 0;
  }
  const cleanEnv = withoutLeakyGitEnv(env);
  const failed = runBuilds(lake, formalDir, cleanEnv);
  if (failed !== 0) return failed;
  const unproved = checkProofDependencies(lake, formalDir, cleanEnv);
  if (unproved !== 0) return unproved;
  return syncVectorSuites(absRoot, formalDir, cleanEnv, options.write ?? false);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const rootArg = args.find((a) => !a.startsWith("-")) ?? ".";
  cli(() => checkFormal(rootArg, { write }));
}
