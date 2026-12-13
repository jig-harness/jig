// Verifies the Lean 4 formal models under `formal/` and checks (or updates)
// the generated conformance vectors in `formal/vectors/delegated-merge.json`.
//
// Exit 0 when all proofs compile with zero `sorry`/custom `axiom` declarations
// and the emitted vectors match the committed file byte-for-byte.
// Exit 1 when proofs fail, a proof placeholder exists, or vectors are stale.
// Exit 2 when `lake` is missing under `JIG_REQUIRE_LEAN=1` (CI) or an input
// cannot be read. Without `JIG_REQUIRE_LEAN=1`, a missing `lake` skips with a
// warning so contributors without `elan` can still run `bun run gates`.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { couldNotCheck } from "../../lib/findings.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";

const RULE = "formal-proofs";
const VECTORS_REL = "formal/vectors/delegated-merge.json";
const PLACEHOLDER_RE = /^\s*(?:sorry|axiom\b)/m;

export function findLake(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const fromPath = Bun.which("lake");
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
  return results.sort();
}

export function findProofPlaceholders(formalDir: string): string[] {
  return listLeanFiles(formalDir)
    .filter((file) => PLACEHOLDER_RE.test(readFileSync(file, "utf8")))
    .map((file) => relative(formalDir, file));
}

export function formatVectorsJson(
  raw: string,
  absRoot?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const parsed: unknown = JSON.parse(raw);
  const pretty = `${JSON.stringify(parsed, null, 2)}\n`;
  if (absRoot === undefined) return pretty;
  const biomeBin = join(
    absRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "biome.cmd" : "biome",
  );
  if (!existsSync(biomeBin)) return pretty;
  const formatted = spawnSync(
    biomeBin,
    ["format", "--stdin-file-path", VECTORS_REL],
    {
      cwd: absRoot,
      env: withoutLeakyGitEnv(env),
      input: pretty,
      encoding: "utf8",
    },
  );
  return formatted.status === 0 && formatted.stdout ? formatted.stdout : pretty;
}

type EmitResult = { ok: true; json: string } | { ok: false; code: number };

function buildAndEmitVectors(
  lake: string,
  absRoot: string,
  formalDir: string,
  env: Record<string, string | undefined>,
): EmitResult {
  const cleanEnv = withoutLeakyGitEnv(env);
  const build = spawnSync(lake, ["build"], {
    cwd: formalDir,
    env: cleanEnv,
    encoding: "utf8",
  });
  if (build.status !== 0) {
    if (build.stderr) process.stderr.write(build.stderr);
    if (build.stdout) process.stdout.write(build.stdout);
    console.error(`${RULE}: lake build failed in formal/`);
    return { ok: false, code: 1 };
  }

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
    env: cleanEnv,
    encoding: "utf8",
  });
  if (emitted.status !== 0) {
    if (emitted.stderr) process.stderr.write(emitted.stderr);
    return {
      ok: false,
      code: couldNotCheck(
        RULE,
        `vector generator exited ${emitted.status ?? "null"}`,
        env,
      ),
    };
  }
  return { ok: true, json: formatVectorsJson(emitted.stdout, absRoot, env) };
}

function compareOrWriteVectors(
  vectorsPath: string,
  formatted: string,
  write: boolean,
): number {
  if (write) {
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
  const emitted = buildAndEmitVectors(lake, absRoot, formalDir, env);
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
