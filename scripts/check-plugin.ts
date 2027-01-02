// The `jig` plugin as the agent tools install it. Builds the artifact the
// release channels carry (tools/plugin/artifact.ts) from the working tree,
// checks that the two plugin manifests and the two marketplace files describe
// one plugin, and runs Claude Code's own validator, strict, over the
// artifact. Codex has no validator; its files are held to the agreement
// checks. Exit 1 on a finding; 2 when it cannot check: a file is unreadable,
// or `claude` is missing where JIG_REQUIRE_CLAUDE=1 (CI) demands it.
// Without that variable a missing `claude` skips the validator with a warning,
// so a contributor without Claude Code can still run the gates. A relative
// link in a shipped Markdown file must resolve inside `plugin/`, the part a
// machine installs: a link to the rest of the repository is an absolute URL
// (modules/AGENTS.md).
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { cli } from "../lib/cli.ts";
import { DEVELOPMENT_VERSION } from "../packages/protocol/src/build-identity.ts";
import { decode, markdownLinks } from "../lib/markdown-links.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { type Drained, drain, KEEP_BYTES } from "../lib/bounded-shell.ts";
import { settleRooted, spawnRooted } from "../lib/tree-root.ts";
import {
  MARKETPLACE_FILES,
  PLUGIN_DIR,
  writeWorkingArtifact,
} from "../tools/plugin/artifact.ts";
import { pluginArtifactImportProblems } from "../tools/packages/artifact-check.ts";
import { outsidePluginLayout } from "../tools/plugin/layout.ts";
import { declaredVersionProblem } from "../tools/plugin/declared-version.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";

const RULE = "plugin-as-installed";

/** The plugin's and the marketplace's name; never changes (plugin/AGENTS.md). */
export const NAME = "jig";

const CLAUDE_MANIFEST = `${PLUGIN_DIR}/.claude-plugin/plugin.json`;
const CODEX_MANIFEST = `${PLUGIN_DIR}/.codex-plugin/plugin.json`;
const [CLAUDE_MARKETPLACE, CODEX_MARKETPLACE] = MARKETPLACE_FILES;

/** The fields both plugin manifests carry, which must therefore agree. */
export const SHARED_FIELDS = [
  "name",
  "version",
  "description",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "skills",
] as const;

type Json = Record<string, unknown>;

function finding(file: string, problem: string, remedy: string): Finding {
  return { rule: RULE, file, problem, remedy };
}

/**
 * What is wrong with the manifests and marketplace files, read from `files`
 * (path → parsed JSON): both manifests named `jig` with every shared field
 * equal, and both marketplaces named `jig`, listing `jig` at `./plugin` alone.
 */
export function manifestFindings(files: Record<string, Json>): Finding[] {
  const claude = files[CLAUDE_MANIFEST] ?? {};
  const codex = files[CODEX_MANIFEST] ?? {};
  const differing = SHARED_FIELDS.filter(
    (field) => JSON.stringify(claude[field]) !== JSON.stringify(codex[field]),
  ).map((field) =>
    finding(
      CODEX_MANIFEST,
      `"${field}" differs from ${CLAUDE_MANIFEST}`,
      `give both manifests the same "${field}": the two tools install one plugin`,
    ),
  );
  return [
    ...pluginManifestFindings(CLAUDE_MANIFEST, claude),
    ...pluginManifestFindings(CODEX_MANIFEST, codex),
    ...differing,
    ...marketplaceFindings(CLAUDE_MARKETPLACE, files, "./plugin"),
    ...marketplaceFindings(CODEX_MARKETPLACE, files, {
      source: "local",
      path: "./plugin",
    }),
  ];
}

/** One plugin manifest: named `jig`, at the development version or a `major.minor.patch` one. */
function pluginManifestFindings(file: string, manifest: Json): Finding[] {
  const out: Finding[] = [];
  if (manifest.name !== NAME)
    out.push(
      finding(
        file,
        `the plugin is named ${JSON.stringify(manifest.name)}, not "${NAME}"`,
        `keep "${NAME}": a new name is a new plugin to every machine; a rename goes through the marketplace's \`renames\` map (plugin/AGENTS.md)`,
      ),
    );
  if (
    manifest.version !== DEVELOPMENT_VERSION &&
    !/^\d+\.\d+\.\d+$/.test(String(manifest.version))
  )
    out.push(
      finding(
        file,
        `version ${JSON.stringify(manifest.version)} is neither ${DEVELOPMENT_VERSION} nor major.minor.patch`,
        `a release's build writes its number; keep ${DEVELOPMENT_VERSION}, as on main`,
      ),
    );
  return out;
}

/** A released number in the manifest names the plugin it was tagged with, and no other. */
function versionFindings(
  root: string,
  files: Record<string, Json>,
  written: readonly string[],
): Finding[] {
  const version = String(files[CLAUDE_MANIFEST]?.version);
  // Anything else is a finding of its own.
  if (!/^\d+\.\d+\.\d+$/.test(version)) return [];
  const problem = declaredVersionProblem(root, version, written);
  return problem === null
    ? []
    : [
        finding(
          CLAUDE_MANIFEST,
          problem,
          `write ${DEVELOPMENT_VERSION} in both manifests: a release's build gives the plugin its number`,
        ),
      ];
}

/** One marketplace file: named `jig`, listing `jig` at `source` alone. */
function marketplaceFindings(
  file: string,
  files: Record<string, Json>,
  source: unknown,
): Finding[] {
  const marketplace = files[file] ?? {};
  const plugins = Array.isArray(marketplace.plugins)
    ? (marketplace.plugins as Json[])
    : [];
  const out: Finding[] = [];
  if (marketplace.name !== NAME)
    out.push(
      finding(
        file,
        `the marketplace is named ${JSON.stringify(marketplace.name)}, not "${NAME}"`,
        `keep "${NAME}": machines registered it under that name, and the plugin id is ${NAME}@${NAME}`,
      ),
    );
  const only = plugins.length === 1 ? plugins[0] : undefined;
  if (
    only?.name !== NAME ||
    JSON.stringify(only?.source) !== JSON.stringify(source)
  )
    out.push(
      finding(
        file,
        `the marketplace must list one plugin, "${NAME}", with source ${JSON.stringify(source)}`,
        "list plugin/ as the one plugin (docs/adr/ADR-0002-the-plugin-is-its-directory.md)",
      ),
    );
  return out;
}

/** Directories whose Markdown is copied elsewhere, as check-md-links skips them. */
const UNCHECKED_DIRS = ["templates", "fixtures", "fixture", "seeds"];

/**
 * The relative links in the artifact's Markdown (`written`, paths inside
 * `out`) that point at nothing the installed plugin holds: a target outside
 * `plugin/` resolves in the repository but not where the plugin is
 * installed.
 */
export function linkFindings(out: string, written: string[]): Finding[] {
  return written
    .filter(
      (path) =>
        path.endsWith(".md") &&
        !path.split("/").some((part) => UNCHECKED_DIRS.includes(part)),
    )
    .flatMap((path) => brokenLinks(out, path));
}

/** The relative links in one artifact file that leave the plugin or miss. */
function brokenLinks(out: string, path: string): Finding[] {
  const content = readFileSync(join(out, path), "utf8");
  return markdownLinks(content)
    .filter(({ target }) => !resolvesInside(out, path, target))
    .map(({ target, line }) => ({
      rule: RULE,
      file: path,
      line,
      problem: `the link to ${target} resolves to nothing the installed plugin holds`,
      remedy:
        "link a file outside plugin/ by its absolute URL (https://github.com/jig-harness/jig/blob/main/…), as modules/AGENTS.md says",
    }));
}

/**
 * Whether a link target is a URL or anchor, or a file inside the installed
 * plugin: `plugin/` alone is copied to a machine, so a marketplace file the
 * artifact also holds is outside it. Symbolic links are followed, so one that
 * points out of the plugin is outside it too.
 */
function resolvesInside(out: string, path: string, target: string): boolean {
  if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) return true;
  const bare = decode(target.split(/[?#]/)[0] ?? "");
  if (!bare) return true;
  const resolved = join(out, dirname(path), bare);
  if (!existsSync(resolved)) return false;
  const root = realpathSync(join(out, PLUGIN_DIR));
  const inside = relative(root, realpathSync(resolved));
  return (
    inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
  );
}

const VALIDATE_TIMEOUT_SEC = 120;

class PluginValidatorError extends Error {
  override name = "PluginValidatorError";
}

export interface PluginCheckOptions {
  /** Shared concurrency slot limiter (e.g. from scripts/gates-runner.ts). */
  withSlot?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
}

type SpawnClaudeResult =
  | { missing: true }
  | { missing: false; code: number | null; output: string };

function claudeOutput(stdout: Drained, stderr: Drained): string {
  const truncated = [
    stdout.truncated ? "stdout" : "",
    stderr.truncated ? "stderr" : "",
  ].filter(Boolean);
  const note = truncated.length
    ? `\n(output truncated: only the last ${KEEP_BYTES / 1024} KiB of ${truncated.join(" and ")} is shown)`
    : "";
  return `${stdout.text}${stderr.text}${note}`;
}

/**
 * Run `claude <args>` asynchronously in a process tree the caller owns:
 * ended with it, its pipes drained with a bound after it ends, and its
 * missing binary reported directly. It never blocks the gate runner.
 */
async function spawnClaude(
  args: string[],
  env: Record<string, string | undefined>,
): Promise<SpawnClaudeResult> {
  const childEnv = withoutLeakyGitEnv(env);
  const tree = spawnRooted(["claude", ...args], {
    cwd: process.cwd(),
    env: childEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: VALIDATE_TIMEOUT_SEC,
  });
  const settled = settleRooted(tree);
  const output = Promise.all([
    drain(tree.child.stdout, settled),
    drain(tree.child.stderr, settled),
  ]);
  try {
    const [{ end, rootGone, cleanupError, timedOut }, [stdout, stderr]] =
      await Promise.all([settled, output]);
    if (!rootGone)
      throw new PluginValidatorError(
        `claude ${args.join(" ")} kept running after it was ended`,
      );
    if (cleanupError)
      throw new PluginValidatorError(
        `claude ${args.join(" ")} process tree cleanup failed: ${cleanupError}`,
      );
    if (end.startError) {
      if (end.startError.code === "ENOENT") return { missing: true };
      throw new PluginValidatorError(
        `claude ${args.join(" ")} could not start: ${end.startError.message}`,
      );
    }
    if (timedOut)
      throw new PluginValidatorError(
        `claude ${args.join(" ")} did not finish within ${VALIDATE_TIMEOUT_SEC} seconds`,
      );
    if (!stdout.complete || !stderr.complete)
      throw new PluginValidatorError(
        `claude ${args.join(" ")} output was not read to its end`,
      );
    if (!end.reported)
      throw new PluginValidatorError(
        `claude ${args.join(" ")} ended without reporting its exit status`,
      );
    return {
      missing: false,
      code: end.code,
      output: claudeOutput(stdout, stderr),
    };
  } finally {
    tree.release();
  }
}

type ValidateOutcome =
  | { kind: "missing"; target: string }
  | { kind: "finding"; finding: Finding | null };

type ValidatorResult =
  | { kind: "skipped" }
  | { kind: "checked"; findings: Finding[] }
  | { kind: "incomplete"; findings: Finding[]; missingTargets: string[] }
  | {
      kind: "failed";
      findings: Finding[];
      failures: string[];
      missingTargets: string[];
    };

/** Run `claude plugin validate --strict` on `target`; a finding when it fails. */
async function validate(
  target: string,
  shown: string,
  env: Record<string, string | undefined>,
  withSlot?: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<ValidateOutcome> {
  const run = () =>
    spawnClaude(["plugin", "validate", "--strict", target], env);
  const result = await (withSlot ? withSlot(run) : run());
  if (result.missing) return { kind: "missing", target: shown };
  if (result.code === 0) return { kind: "finding", finding: null };
  return {
    kind: "finding",
    finding: finding(
      shown,
      `claude plugin validate --strict fails as installed:\n${result.output.trim()}`,
      "fix what the validator names; a file only development needs belongs in __tests__/ or is left out by tools/plugin/artifact.ts",
    ),
  };
}

/** The four JSON files from the built artifact, or why they cannot be read. */
function readFiles(out: string): Record<string, Json> | string {
  const files: Record<string, Json> = {};
  for (const file of [
    CLAUDE_MANIFEST,
    CODEX_MANIFEST,
    CLAUDE_MARKETPLACE,
    CODEX_MARKETPLACE,
  ])
    try {
      files[file] = JSON.parse(readFileSync(join(out, file), "utf8"));
    } catch (error) {
      return `${file} is not in the artifact or is not JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
  return files;
}

/**
 * Claude Code's validator over the artifact: its marketplace (which validates
 * the plugin it lists) and its plugin, run asynchronously. Returns `skipped`
 * only when both launches report `claude` missing; mixed results fail closed
 * while preserving any finding from the validator that ran.
 */
async function validatorFindings(
  out: string,
  env: Record<string, string | undefined>,
  withSlot?: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<ValidatorResult> {
  const settled = await Promise.allSettled([
    validate(out, CLAUDE_MARKETPLACE, env, withSlot),
    validate(join(out, PLUGIN_DIR), PLUGIN_DIR, env, withSlot),
  ]);
  const outcomes: ValidateOutcome[] = [];
  const failures: string[] = [];
  for (const outcome of settled) {
    if (outcome.status === "rejected") {
      failures.push(
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason),
      );
      continue;
    }
    outcomes.push(outcome.value);
  }
  const missingTargets = outcomes
    .filter(
      (outcome): outcome is Extract<ValidateOutcome, { kind: "missing" }> =>
        outcome.kind === "missing",
    )
    .map((outcome) => outcome.target);
  const findings = outcomes
    .map((outcome) => (outcome.kind === "finding" ? outcome.finding : null))
    .filter((found): found is Finding => found !== null);
  // One validator's failure never discards the sibling validator's finding;
  // the caller reports the finding and still fails closed.
  if (failures.length > 0)
    return { kind: "failed", findings, failures, missingTargets };
  if (outcomes.length > 0 && missingTargets.length === outcomes.length)
    return { kind: "skipped" };
  if (missingTargets.length > 0)
    return { kind: "incomplete", findings, missingTargets };
  return { kind: "checked", findings };
}

export async function checkPlugin(
  root = ".",
  env: Record<string, string | undefined> = process.env,
  options: PluginCheckOptions = {},
): Promise<number> {
  const { withSlot } = options;
  const charge = <T>(fn: () => T): Promise<T> =>
    withSlot ? withSlot(async () => fn()) : Promise.resolve().then(fn);
  const out = mkdtempSync(join(tmpdir(), "jig-plugin-artifact-"));
  try {
    const built = await charge(
      ():
        | { written: string[]; files: Record<string, Json> }
        | { problem: string } => {
        let written: string[];
        try {
          written = writeWorkingArtifact(root, out);
        } catch (error) {
          return {
            problem: `building the artifact failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const files = readFiles(out);
        if (typeof files === "string") return { problem: files };
        return { written, files };
      },
    );
    if ("problem" in built) return couldNotCheck(RULE, built.problem, env);
    const validated = await validatorFindings(out, env, withSlot);
    if (validated.kind === "skipped" && env.JIG_REQUIRE_CLAUDE === "1")
      return couldNotCheck(
        RULE,
        "`claude` is not on PATH and JIG_REQUIRE_CLAUDE=1 demands Claude Code's validator",
        env,
      );
    if (validated.kind === "skipped")
      console.warn(
        `${RULE}: claude is not on PATH, so the plugin was not run through Claude Code's validator; set JIG_REQUIRE_CLAUDE=1 to make that an error`,
      );
    const findings = await charge(() => [
      ...manifestFindings(built.files),
      ...versionFindings(root, built.files, built.written),
      ...built.written
        .filter((path) => outsidePluginLayout(out, path))
        .map((path) =>
          finding(
            path,
            "the plugin artifact ships a harness command or executable skill file",
            "keep the executable in the standalone harness and invoke it through the plugin launcher",
          ),
        ),
      ...pluginArtifactImportProblems(out, built.written).map(
        ({ file, problem }) =>
          finding(
            file,
            problem,
            "bundle shared code into the installation and invoke the harness through the launcher",
          ),
      ),
      ...linkFindings(out, built.written),
      ...(validated.kind === "skipped" ? [] : validated.findings),
    ]);
    const problems: string[] = [];
    if (validated.kind === "incomplete")
      problems.push(
        `claude could not be started for ${validated.missingTargets.join(", ")} after running for another target`,
      );
    if (validated.kind === "failed") {
      problems.push(
        `claude plugin validate --strict could not run: ${validated.failures.join("; ")}`,
      );
      if (validated.missingTargets.length > 0)
        problems.push(
          `claude could not be started for ${validated.missingTargets.join(", ")}`,
        );
    }
    if (findings.length) {
      reportFindings(findings, env);
      for (const problem of problems) console.error(`${RULE}: ${problem}`);
      return 1;
    }
    if (problems.length) return couldNotCheck(RULE, problems.join("; "), env);
    console.log(
      `${RULE}: OK — the artifact matches the plugin layout; manifests and marketplaces agree; every relative link in its Markdown resolves inside it${validated.kind === "checked" ? "; claude plugin validate --strict passes on the artifact" : ""}`,
    );
    return 0;
  } finally {
    await charge(() => rmSync(out, { recursive: true, force: true }));
  }
}

if (import.meta.main) cli(() => checkPlugin(process.argv[2]));
