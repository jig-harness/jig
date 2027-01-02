// Scope: what `jig install` is asked to install, read from its arguments.
import { parseArgs } from "node:util";
import {
  dependencyDirName,
  type Forge,
  forgeEntry,
  type InstallationRecord,
  programEntries,
  type RequestedTool,
  requestedTool,
} from "./record.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

/** The internal command the program just installed refreshes the machine files with. */
export const REFRESH_COMMAND = "refresh-machine-files";

/** Where the release signer's public key comes from: a file, or the text a record holds. */
export type KeySource = { readonly file: string } | { readonly text: string };

export interface InstallRequest {
  /** A directory holding `manifest.json` and `jig-<platform>`. */
  readonly release: string;
  /** The release signer's public key. */
  readonly key: KeySource;
  /** The installation record an upgrade was built from, which must still be the one in force. */
  readonly expectedRecord?: InstallationRecord;
  readonly tools: readonly RequestedTool[];
  readonly programs: { readonly git: string; readonly gh?: string };
  readonly forges: readonly Forge[];
  /** Directory names whose installed contents a worktree may hold; none when omitted. */
  readonly dependencyDirs?: readonly string[];
  /** The Bun the `jig` command should run, when one is asked for. */
  readonly bun?: string | undefined;
  /** Whether each agent tool is asked to update its own copy of the plugin afterwards. */
  readonly updatesTools?: boolean;
}

const USAGE =
  "usage: jig install --release <directory> --trust-key <file> --git <absolute path> [--gh <absolute path>] [--tool <id>=<plugin root>,<program>]... [--forge <host>=<api base>]... [--dependencies <directory name>]... [--bun <absolute path>]";

const malformed = (problem: string) =>
  refuse("invalid-request", `${problem}; ${USAGE}`);

/** The two sides of the first `mark`. */
function split(written: string, mark: string): [string, string] {
  const at = written.indexOf(mark);
  return at < 0
    ? [written, ""]
    : [written.slice(0, at), written.slice(at + mark.length)];
}

export function toolFrom(written: string): Outcome<RequestedTool> {
  const [id, places] = split(written, "=");
  const [pluginRoot, program] = split(places, ",");
  const read = requestedTool({ id, pluginRoot, program }, "--tool");
  return read.ok ? ok(read.value) : malformed(`${read.at} is not valid`);
}

/** The forges named, and GitHub's own when none is. */
function forgesFrom(written: readonly string[]): Outcome<readonly Forge[]> {
  const named =
    written.length === 0 ? ["github.com=https://api.github.com"] : written;
  const forges: Forge[] = [];
  for (const entry of named) {
    const [host, apiBase] = split(entry, "=");
    const read = forgeEntry({ host, apiBase }, "--forge");
    if (!read.ok) return malformed(`${read.at} is not valid`);
    forges.push(read.value);
  }
  return ok(forges);
}

/** The dependency directory names written, or why one is not a plain name. */
function dependenciesFrom(
  written: readonly string[],
): Outcome<readonly string[]> {
  for (const name of written) {
    if (!dependencyDirName(name, "--dependencies").ok)
      return malformed(
        `--dependencies ${JSON.stringify(name)} is not a plain directory name`,
      );
  }
  return ok(written);
}

function optionsOf(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: false,
    options: {
      release: { type: "string" },
      "trust-key": { type: "string" },
      git: { type: "string" },
      gh: { type: "string" },
      tool: { type: "string", multiple: true },
      forge: { type: "string", multiple: true },
      dependencies: { type: "string", multiple: true },
      bun: { type: "string" },
    },
  }).values;
}

function parsedOptions(
  args: readonly string[],
): Outcome<ReturnType<typeof optionsOf>> {
  try {
    return ok(optionsOf(args));
  } catch (error) {
    return malformed(error instanceof Error ? error.message : "not readable");
  }
}

export function installRequest(
  args: readonly string[],
): Outcome<InstallRequest> {
  const options = parsedOptions(args);
  if (!options.ok) return options;
  const {
    release,
    "trust-key": trustKey,
    git,
    gh,
    tool,
    forge,
    dependencies,
    bun,
  } = options.value;
  if (!release || !trustKey)
    return malformed("a release and its key are needed");
  const programs = programEntries(
    gh === undefined ? { git } : { git, gh },
    "-",
  );
  if (!programs.ok) return malformed("git and gh need absolute paths");
  const tools: RequestedTool[] = [];
  for (const written of tool ?? []) {
    const read = toolFrom(written);
    if (!read.ok) return read;
    tools.push(read.value);
  }
  const forges = forgesFrom(forge ?? []);
  if (!forges.ok) return forges;
  const dirs = dependenciesFrom(dependencies ?? []);
  if (!dirs.ok) return dirs;
  return ok({
    release,
    key: { file: trustKey },
    ...(bun === undefined ? {} : { bun }),
    tools,
    programs: programs.value,
    forges: forges.value,
    ...(dirs.value.length === 0 ? {} : { dependencyDirs: dirs.value }),
  });
}
