// Verifies the Lean 4 formal models under `formal/` and checks (or updates)
// the generated conformance vectors in `formal/vectors/delegated-merge.json`.
//
// Exit 0 when all proofs compile with zero `sorry`/custom `axiom` declarations
// and the emitted vectors match the committed file byte-for-byte.
// Exit 1 when proofs fail, a proof placeholder exists, or vectors are stale.
// Exit 2 when `lake` is missing under `JIG_REQUIRE_LEAN=1` (CI), an input
// cannot be read, or a required child (Lean, the vector generator, Biome)
// cannot run. Without `JIG_REQUIRE_LEAN=1`, a missing `lake` skips with a
// warning so contributors without `elan` can still run `bun run gates`.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { couldNotCheck } from "../../lib/findings.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";

const RULE = "formal-proofs";
const VECTORS_REL = "formal/vectors/delegated-merge.json";
const BUILD_DEADLINE_MS = 15 * 60_000;
const EMIT_DEADLINE_MS = 2 * 60_000;
const FORMAT_DEADLINE_MS = 60_000;
const PLACEHOLDERS = new Set(["sorry", "axiom"]);
const IDENTIFIER = /[\p{L}_][\p{L}\p{N}_']*/gu;

/** One line comment, ending before the newline: Lean's own line comments do
    not nest. */
function skipLineComment(source: string, start: number): number {
  const end = source.indexOf("\n", start + 2);
  return end === -1 ? source.length : end + 1;
}

/** One string literal, ending past its closing quote or at end of input. */
function skipStringLiteral(source: string, start: number): number {
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === '"') return i + 1;
  }
  return source.length;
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

/** What a removed construct leaves behind. Lean treats a comment as
    whitespace, so the blanked source keeps a separator too: without one the
    tokens on either side fuse, and `by/- c -/sorry` reads as the single
    identifier `bysorry` rather than the placeholder it names. */
const PROSE_SEPARATOR = " ";

/** Lean source with every comment and string literal blanked to one
    separator, so prose and a docstring's example never read as a placeholder
    the proof still uses, and a placeholder glued to a comment still does.
    Each construct is replaced at this one site, so a construct added later
    cannot skip its separator. */
export function stripLeanProse(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const pair = source.slice(i, i + 2);
    let end: number | null = null;
    if (pair === "/-") end = skipBlockComment(source, i);
    else if (pair === "--") end = skipLineComment(source, i);
    else if (source[i] === '"') end = skipStringLiteral(source, i);
    if (end === null) {
      out += source[i];
      i += 1;
    } else {
      out += PROSE_SEPARATOR;
      i = end;
    }
  }
  return out;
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
    ["format", "--stdin-file-path", VECTORS_REL],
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
  const targets = listLeanFiles(formalDir).map((file) =>
    moduleNameOf(formalDir, file),
  );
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

/** Run the built generator and format what it emits. */
function emitVectors(
  absRoot: string,
  formalDir: string,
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

  const emitted = spawnSync(exePath, [], {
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
  const formatted = formatVectorsJson(emitted.stdout, absRoot, env);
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
  vectorsPath: string,
  formatted: string,
  write: boolean,
): number {
  if (write) {
    mkdirSync(dirname(vectorsPath), { recursive: true });
    writeFileSync(vectorsPath, formatted);
    console.log(`${RULE}: wrote ${VECTORS_REL}`);
    return 0;
  }
  if (!existsSync(vectorsPath)) {
    console.error(
      `${RULE}: ${VECTORS_REL} is missing; run \`bun tools/formal/check-formal.ts --write\``,
    );
    return 1;
  }
  if (readFileSync(vectorsPath, "utf8") !== formatted) {
    console.error(
      `${RULE}: ${VECTORS_REL} is stale against formal/ Lean models; run \`bun tools/formal/check-formal.ts --write\``,
    );
    return 1;
  }
  console.log(
    `${RULE}: OK — Lean 4 proofs compiled with zero placeholders and ${VECTORS_REL} is fresh`,
  );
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
      `${RULE}: proof placeholder (sorry/axiom) found in: ${placeholders.join(", ")}`,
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
  const emitted = emitVectors(absRoot, formalDir, cleanEnv);
  if (!emitted.ok) return emitted.code;
  return compareOrWriteVectors(
    join(absRoot, VECTORS_REL),
    emitted.json,
    options.write ?? false,
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const rootArg = args.find((a) => !a.startsWith("-")) ?? ".";
  cli(() => checkFormal(rootArg, { write }));
}
