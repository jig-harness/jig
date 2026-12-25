/**
 * How a Codex launch names its reasoning effort. Codex 0.180.0 added
 * `--effort <LEVEL>` to `codex` and `codex exec`, and warns on the older
 * `-c model_reasoning_effort=…` at each use; 0.159.0 to 0.179.0 refuse
 * `--effort`. So a launch whose Codex version is known to be 0.180.0 or later
 * takes the flag, and every other launch keeps the override its version
 * accepts. A caller that does not know the version reads it from the
 * program's `--version` (#4915).
 */
import { spawnSync } from "node:child_process";

/** The first Codex release whose command lines take `--effort`. */
const CODEX_EFFORT_FLAG_SINCE: readonly [number, number, number] = [0, 180, 0];

/** Environment variables withheld from a `--version` probe so live account state and credentials stay untouched. */
const PROBE_ENV_OMIT =
  /^(CODEX_.*|OPENAI_.*|DRIVE_PR_.*|JIG_.*|GH_TOKEN|GITHUB_TOKEN|XDG_(CONFIG|DATA|STATE)_HOME)$/i;

/** The longest a `--version` probe of the pass's executable may run. */
const VERSION_PROBE_MS = 750;

/** A version token in `version` (`0.180.0`, or `codex --version`'s `codex-cli 0.180.0`, with or without SemVer build metadata). */
function versionToken(text: string | null | undefined): string | undefined {
  const found = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[^\s+]+)?(?:\+\S+)?)(?:\s|$)/.exec(
    text?.trim() ?? "",
  );
  return found?.[1];
}

/**
 * Whether Codex `version` takes `--effort`; `false` for a version that is not
 * known, cannot be read, or is a pre-release of 0.180.0.
 */
function codexTakesEffort(version: string | null | undefined): boolean {
  const found =
    /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(-[^\s+]+)?(?:\+\S+)?(?:\s|$)/.exec(
      version?.trim() ?? "",
    );
  if (found === null) return false;
  const parts = [found[1], found[2], found[3]].map(Number);
  for (let i = 0; i < 3; i++) {
    const have = parts[i] as number;
    const need = CODEX_EFFORT_FLAG_SINCE[i] as number;
    if (have !== need) return have > need;
  }
  return found[4] === undefined;
}

/** A scrubbed environment for a `--version` probe without live account directories or credentials. */
function probeEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && !PROBE_ENV_OMIT.test(key)) out[key] = value;
  if (process.platform !== "win32")
    out.CODEX_HOME = "/dev/null/jig-version-probe";
  return out;
}

/**
 * The path a spawn of `program` from `cwd` runs, resolved before spawning so
 * the spawn depends on no later PATH lookup (Sonar S4036), or `null` when it
 * is not on `env`'s `PATH`.
 */
function executableOf(
  program: string,
  env: Record<string, string | undefined>,
  cwd: string,
): string | null {
  const path = env.PATH ?? env.Path;
  return Bun.which(program, path === undefined ? { cwd } : { PATH: path, cwd });
}

/**
 * The version `program` reports for `--version`, or `undefined` when it does
 * not start, fails, takes longer than `VERSION_PROBE_MS`, or prints no
 * version.
 */
export function codexProgramVersion(
  program = "codex",
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const executable = executableOf(program, env, cwd);
  if (executable === null) return undefined;
  const ran = spawnSync(executable, ["--version"], {
    cwd,
    env: probeEnv(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: VERSION_PROBE_MS,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  });
  if (ran.error !== undefined || ran.status !== 0) return undefined;
  return versionToken((ran.stdout ?? "").split("\n")[0]);
}

/** The `-c` override every supported Codex accepts, and what a launch of unknown version takes. */
export function codexEffortOverride(effort: string): string[] {
  return ["-c", `model_reasoning_effort="${effort}"`];
}

/** The words of a Codex launch at `effort` on Codex `version`. */
export function codexEffort(
  effort: string,
  version: string | null | undefined,
): string[] {
  return codexTakesEffort(version)
    ? ["--effort", effort]
    : codexEffortOverride(effort);
}

/** The effort inside `codexEffortOverride`'s second word. */
const OVERRIDE_WORD = /^model_reasoning_effort="([^"]*)"$/;

/**
 * The Codex arguments `args` with an effort override respelled as the
 * version `program` reports takes it; `args` as they are, with nothing
 * started, when they hold no override. It runs `program`, so a managed
 * launch calls it inside the isolation.
 */
export function codexArgsFor(
  program: string,
  args: readonly string[],
): readonly string[] {
  const at = args.findIndex(
    (word, i) => i > 0 && args[i - 1] === "-c" && OVERRIDE_WORD.test(word),
  );
  const effort = OVERRIDE_WORD.exec(args[at] ?? "")?.[1];
  if (effort === undefined) return args;
  return [
    ...args.slice(0, at - 1),
    ...codexEffort(effort, codexProgramVersion(program)),
    ...args.slice(at + 1),
  ];
}
