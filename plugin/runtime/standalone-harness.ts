/**
 * The launcher of the standalone harness: the separately installed `jig`
 * program that does local work. It finds that program in one of two ways,
 * the installation record its installer wrote (`~/.jig/harness/installation.json`,
 * `JIG_HOME` moves `~/.jig`) or an absolute path the caller gives with what it
 * must be, and in no other: not on `PATH`, through a shell, in a checkout or
 * the plugin cache, and never by downloading it.
 *
 * Before every start, without the network, it checks the record, the signed
 * release manifest and the program's own bytes (`standalone-harness-release.ts`),
 * then asks the program to confirm itself (`standalone-harness-session.ts`).
 * Only then does the program get the arguments after `--`, unchanged, on the
 * caller's own standard streams; the exit code is the program's. Anything
 * that does not match stops with exit 4, the reason and how to reinstall,
 * and nothing is started with the arguments.
 *
 * Checking a file and then running it leaves a moment in which it could be
 * replaced. Only someone who can already change files in this user's own
 * directories could use it, and they need no launcher to run their program.
 *
 * `launcher.ts` beside this file is another program: it runs the installed
 * plugin's own `jig` command and scheduled jobs.
 *
 *   bun --no-env-file --config=<plugin>/runtime/bunfig.toml \
 *     <plugin>/runtime/standalone-harness.ts [--require <operation,…>] \
 *     [--harness <path> --digest <sha256:…> --manifest <path> --key <base64>] \
 *     -- <harness arguments…>
 *
 * The two options before the file keep the working directory's `.env` and
 * `bunfig.toml` from running code in the launcher itself.
 */
import { parseArgs } from "node:util";
import {
  attempt,
  type Failure,
  failed,
  ok,
  type Outcome,
} from "../shared/outcome.ts";
import {
  DIGEST,
  type NamedHarness,
  OPERATION,
  verifyHarness,
} from "./standalone-harness-release.ts";
import {
  HANDSHAKE_MS,
  handshake,
  harnessEnvironment,
  invoke,
} from "./standalone-harness-session.ts";

/** The hub protocol's codes a start can end with, and this command's exit for each. */
const EXIT = {
  "invalid-request": 2,
  "version-incompatible": 4,
  "internal-defect": 11,
} as const;
type Code = keyof typeof EXIT;

const USAGE =
  "usage: standalone-harness.ts [--require <operation,…>] [--harness <path> --digest <sha256:…> --manifest <path> --key <base64>] -- <harness arguments…>";
const REINSTALL = `jig: to repair it, reinstall the tested set from a downloaded release folder: <release folder>/jig-${process.platform}-${process.arch} install --release <release folder> --trust-key <key file> --git <git program> --tool <claude-code|codex>=<plugin folder>,<its program>`;

/** One start: which harness, what it must offer and what it is given. */
export interface LaunchRequest {
  /** The harness the caller names; without one, the installation record's. */
  named?: NamedHarness;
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

/** Checks the harness, asks it to confirm itself and runs it: its exit code, or why it was not run. */
export async function launch(
  request: LaunchRequest,
  place: LaunchPlace,
): Promise<Outcome<number, Code>> {
  const { named, required, args } = request;
  const harness = verifyHarness(named, required, place.env, place.cwd);
  if (!harness.ok) return harness;
  const session = {
    cwd: place.cwd,
    env: harnessEnvironment(place.env),
    handshakeMs: place.handshakeMs ?? HANDSHAKE_MS,
  };
  const ready = await handshake(harness.value, session);
  return ready.ok ? invoke(harness.value, args, session) : ready;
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
      require: text,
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

/** The command line as a request; the harness's arguments are never read here. */
export function parseLaunch(
  argv: readonly string[],
): Outcome<LaunchRequest, "invalid-request"> {
  const line = splitLine(argv);
  if (line === null || line.args.length === 0)
    return invalid(
      "the harness's own arguments go after --, its command first",
    );
  const parsed = attempt("invalid-request", "the launcher's options", () =>
    options(line.own),
  );
  if (!parsed.ok) return parsed;
  const named = namedHarness(parsed.value);
  if (!named.ok) return named;
  const required = (parsed.value.require ?? []).flatMap((list) =>
    list.split(","),
  );
  const unknown = required.find((operation) => !OPERATION.test(operation));
  if (unknown !== undefined)
    return invalid(`--require names no operation: ${JSON.stringify(unknown)}`);
  return ok({
    ...(named.value === undefined ? {} : { named: named.value }),
    required,
    args: line.args,
  });
}

/** Says on standard error why nothing was run, without any control character, and gives the exit code. */
function refuse(failure: Failure<Code>): number {
  console.error(
    `jig: ${failure.code}: ${failure.reason.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`,
  );
  if (failure.code === "invalid-request") console.error(USAGE);
  if (failure.code === "version-incompatible") console.error(REINSTALL);
  return EXIT[failure.code];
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
      const reason = error instanceof Error ? error.message : String(error);
      process.exitCode = refuse({ code: "internal-defect", reason });
    },
  );
