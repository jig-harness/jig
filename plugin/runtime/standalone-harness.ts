/**
 * The launcher of the standalone harness: the separately installed `jig`
 * program that does local work. It finds that program through the
 * installation record its installer wrote (`~/.jig/harness/installation.json`,
 * `JIG_HOME` moves `~/.jig`), or at an absolute path the caller gives with
 * what it must be. Naming it pins which installed set the caller expects; the
 * record must name that same set, or the harness refuses the handshake.
 * Nothing else finds a harness: not `PATH`, a shell, a checkout or the plugin
 * cache, and it is never downloaded.
 *
 * Before every start, without the network, it checks the record, the signed
 * release manifest and the program's own bytes (`standalone-harness-release.ts`),
 * then asks the program to confirm itself (`standalone-harness-session.ts`).
 * Only then does the program get the arguments after `--`, unchanged, on the
 * caller's own standard streams; the exit code is the program's. Anything
 * that does not match stops with exit 4, the reason and how to reinstall,
 * and nothing is started with the arguments.
 *
 * The files themselves are checked, the directories above them are not.
 * Checking a file and then running it leaves a moment in which whoever can
 * write to one of those directories could replace it. The installer keeps the
 * harness's own directory private to this user; keeping the ones above it
 * closed to other users is the person's part.
 *
 * A release nothing has installed yet is started the same way with
 * `--release <folder> --trust-key <key file>`: the launcher checks the signed
 * manifest with that key and the folder's program against it before the
 * program runs, so its own installer is never the only check of itself. That
 * start has no handshake, because no record names the release yet.
 *
 * The installed `jig` command runs a private copy of this launcher.
 *
 *   bun --no-env-file --config=<plugin>/runtime/bunfig.toml \
 *     <plugin>/runtime/standalone-harness.ts [--operation <operation,…>] \
 *     [--harness <path> --digest <sha256:…> --manifest <path> --key <base64>
 *      | --release <folder> --trust-key <key file>] \
 *     -- <harness arguments…>
 *
 * The options before the file keep the working directory's `.env` and
 * `bunfig.toml` from running code in the launcher itself.
 */
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  attempt,
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../shared/outcome.ts";
import { SKILL_PLUGIN_ROOT } from "../shared/skill-plugin-root.ts";
import { errorName } from "./standalone-harness-files.ts";
import {
  developmentAdvice,
  DIGEST,
  type NamedHarness,
  OPERATION,
  recordPath,
  type ReleaseFolder,
  verifyHarness,
  verifyRelease,
} from "./standalone-harness-release.ts";
import {
  HANDSHAKE_MS,
  handshake,
  harnessEnvironment,
  invoke,
  type StartFailure,
} from "./standalone-harness-session.ts";

/** The hub protocol's codes a start can end with, and this command's exit for each. */
const EXIT = {
  "invalid-request": 2,
  "version-incompatible": 4,
  "internal-defect": 11,
} as const;

/** Why nothing was run: the command line was wrong, or the harness did not start. */
type LaunchFailure = Failure<"invalid-request"> | StartFailure;

const USAGE =
  "usage: standalone-harness.ts [--operation <operation,…>] [--harness <path> --digest <sha256:…> --manifest <path> --key <base64> | --release <folder> --trust-key <key file>] -- <harness arguments…>";
const REINSTALL =
  "jig: to repair it, reinstall the tested set from a downloaded release folder: standalone-harness.ts --release <release folder> --trust-key <key file> -- install --release <release folder> --trust-key <key file> --git <git program> --tool <claude-code|codex>=<plugin folder>,<its program>";

/** One start: which harness, what it must offer and what it is given. */
export interface LaunchRequest {
  /** The harness the caller names; without one, the installation record's. */
  named?: NamedHarness;
  /** A release folder not installed yet, whose own program runs once the launcher checked it. */
  release?: ReleaseFolder;
  /** The protocol operations the caller needs. */
  required: readonly string[];
  /** Passed on unchanged. */
  args: readonly string[];
}

/** Where a start happens, and how long the handshake may take. */
export interface LaunchPlace {
  env: NodeJS.ProcessEnv;
  cwd: string;
  handshakeMs?: number;
}

/** Bind skill scripts to the verified plugin when the launcher can identify it. */
function bindSkillPlugin(
  args: readonly string[],
  root: string | undefined,
  env: NodeJS.ProcessEnv,
  installedCommand: boolean,
): Outcome<undefined, "version-incompatible"> {
  if (args[0] !== "skill") return ok(undefined);
  if (root !== undefined) {
    env[SKILL_PLUGIN_ROOT] = root;
    return ok(undefined);
  }
  const skill = args[1] === "--cwd" ? args[3] : args[1];
  return skill === "audit" && !installedCommand
    ? failed(
        "version-incompatible",
        "install the harness for this plugin before running its audit",
      )
    : ok(undefined);
}

/** Checks the harness, asks it to confirm itself and runs it: its exit code, or why it was not run. */
export async function launch(
  request: LaunchRequest,
  place: LaunchPlace,
): Promise<
  { ok: true; value: number } | { ok: false; failure: LaunchFailure }
> {
  const { named, release, required, args } = request;
  const session = {
    cwd: place.cwd,
    env: harnessEnvironment(place.env),
    handshakeMs: place.handshakeMs ?? HANDSHAKE_MS,
  };
  delete session.env[SKILL_PLUGIN_ROOT];
  if (release !== undefined) {
    if (args[0] !== "install")
      return invalid("--release can only start the install command");
    const checked = verifyRelease(release, place.cwd, required);
    return checked.ok ? invoke(checked.value, args, session) : checked;
  }
  const advice = developmentAdvice(place.env);
  if (advice !== null)
    return {
      ok: false,
      failure: {
        code: "version-incompatible",
        reason: advice,
        isRepairGiven: true,
      },
    };
  const harness = verifyHarness(named, required, place.env, place.cwd);
  if (!harness.ok) return harness;
  const installedCommand =
    dirname(dirname(dirname(import.meta.dir))) ===
    join(dirname(recordPath(place.env)), "launcher");
  const plugin = bindSkillPlugin(
    args,
    harness.value.pluginRoot,
    session.env,
    installedCommand,
  );
  if (!plugin.ok) return plugin;
  const ready = await handshake(harness.value, session);
  if (!ready.ok) return ready;
  return ready.value === true
    ? invoke(harness.value, args, session)
    : ok(ready.value);
}

const invalid = (reason: string, cause?: unknown) =>
  failed("invalid-request", reason, cause);

const text = { type: "string", multiple: true } as const;

/** The launcher's own options, each as every value it was given. */
function options(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    options: {
      harness: text,
      digest: text,
      manifest: text,
      key: text,
      release: text,
      "trust-key": text,
      operation: text,
    },
    strict: true,
    allowPositionals: false,
  }).values;
}

/** The harness the options name: none, or all four of its parts given once. */
function namedHarness(
  given: ReturnType<typeof options>,
): Outcome<NamedHarness | undefined, "invalid-request"> {
  const parts = [given.harness, given.digest, given.manifest, given.key];
  if (parts.every((part) => part === undefined)) return ok(undefined);
  const [path, digest, manifestPath, trustedKey] = parts.map((part) =>
    part?.length === 1 ? part[0] : undefined,
  );
  if (!path || !digest || !manifestPath || !trustedKey)
    return invalid(
      "--harness, --digest, --manifest and --key go together, each given once",
    );
  return DIGEST.test(digest)
    ? ok({ path, digest, manifestPath, trustedKey })
    : invalid("--digest is not sha256: and 64 hexadecimal digits");
}

/**
 * The launcher's own options and the harness's arguments, which the first
 * `--` separates. Bun keeps a `--` that directly follows the script for
 * itself, so a line that does not open with an option is the harness's whole.
 */
function splitLine(
  argv: readonly string[],
): { own: readonly string[]; args: readonly string[] } | null {
  if (argv[0] !== undefined && !argv[0].startsWith("-"))
    return { own: [], args: argv };
  const at = argv.indexOf("--");
  return at < 0 ? null : { own: argv.slice(0, at), args: argv.slice(at + 1) };
}

/** The release folder the options name: none, or both of its parts given once and no installed harness named with them. */
function releaseFolder(
  given: ReturnType<typeof options>,
  named: NamedHarness | undefined,
): Outcome<ReleaseFolder | undefined, "invalid-request"> {
  const parts = [given.release, given["trust-key"]];
  if (parts.every((part) => part === undefined)) return ok(undefined);
  const [folder, keyFile] = parts.map((part) =>
    part?.length === 1 ? part[0] : undefined,
  );
  if (!folder || !keyFile || named !== undefined)
    return invalid(
      "--release and --trust-key go together, each given once, and without --harness",
    );
  return ok({ folder, keyFile });
}

/** The command line as a request; the harness's arguments are never read here. */
export function parseLaunch(
  argv: readonly string[],
): Outcome<LaunchRequest, "invalid-request"> {
  const line = splitLine(argv);
  if (line === null || (line.args.length === 0 && line.own.length > 0))
    return invalid(
      "the harness's own arguments go after --, its command first",
    );
  const parsed = attempt("invalid-request", "the launcher's options", () =>
    options(line.own),
  );
  if (!parsed.ok) return parsed;
  const named = namedHarness(parsed.value);
  if (!named.ok) return named;
  const release = releaseFolder(parsed.value, named.value);
  if (!release.ok) return release;
  const required = (parsed.value.operation ?? []).flatMap((list) =>
    list.split(","),
  );
  const unknown = required.find((operation) => !OPERATION.test(operation));
  if (unknown !== undefined)
    return invalid(
      `--operation names no operation: ${JSON.stringify(unknown)}`,
    );
  return ok({
    ...(named.value === undefined ? {} : { named: named.value }),
    ...(release.value === undefined ? {} : { release: release.value }),
    required,
    args: line.args,
  });
}

/** One line of text without any control character. */
const printable = (line: string): string =>
  line.replace(/[\p{Cc}\p{Cf}]/gu, " ");

/** Says on standard error why nothing was run and what to do, and gives the exit code. */
function refuse(failure: LaunchFailure): number {
  console.error(printable(`jig: ${failure.code}: ${failure.reason}`));
  if (failure.code === "invalid-request") console.error(USAGE);
  else if (failure.isRepairGiven !== true) console.error(REINSTALL);
  return EXIT[failure.code];
}

/** Says where an unexpected error came from; its message may quote what it read, so it is left out. */
function defect(error: unknown): number {
  const stack = error instanceof Error ? (error.stack ?? "") : "";
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line));
  for (const line of [`jig: internal-defect: ${errorName(error)}`, ...frames])
    console.error(printable(line));
  return EXIT["internal-defect"];
}

async function main(argv: readonly string[]): Promise<number> {
  const request = parseLaunch(argv);
  if (!request.ok) return refuse(request.failure);
  const outcome = await launch(request.value, {
    env: process.env,
    cwd: process.cwd(),
  });
  return outcome.ok ? outcome.value : refuse(outcome.failure);
}

if (import.meta.main)
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.exitCode = defect(error);
    },
  );
