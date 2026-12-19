// Scope: the installed set, checked from its bytes before anything is
// started: the record, the manifest its key signed, the harness that is
// running, and each agent plugin. Nothing here reaches the network.
import { fstatSync, openSync, closeSync, statSync } from "node:fs";
import { digestOf, digestOfOpen } from "./digest.ts";
import {
  buildDigest,
  readManifest,
  type ReleaseManifest,
  trustedKey,
} from "./manifest.ts";
import { pluginTreeDigest } from "./plugin-tree.ts";
import {
  type InstallationRecord,
  type InstalledTool,
  parseRecord,
  type RequestedTool,
} from "./record.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
} from "./refusal.ts";
import { type Caller, readTrusted, withTrusted } from "./trusted-file.ts";

/** The harness as this machine runs it. */
export interface Running {
  /** `linux-x64` and the like, as the manifest names a build. */
  readonly platform: string;
  /** The file this process was started from. */
  readonly executable: string;
}

/** Linux answers for the file itself, even when its name was replaced since. */
export const runningHere = (): Running => ({
  platform: `${process.platform}-${process.arch}`,
  executable:
    process.platform === "linux" ? "/proc/self/exe" : process.execPath,
});

export interface Installed {
  readonly record: InstallationRecord;
  readonly manifest: ReleaseManifest;
}

/** Where the record is, who reads it and what runs. */
export interface Place {
  readonly recordPath: string;
  readonly caller: Caller;
  readonly running: Running;
}

/** The running program's digest, and the number of the file it was read from. */
function runningProgram(
  executable: string,
): Outcome<{ digest: string; dev: number; ino: number }> {
  let fd: number | undefined;
  try {
    fd = openSync(executable, "r");
    const { dev, ino } = fstatSync(fd);
    return ok({ digest: digestOfOpen(fd), dev, ino });
  } catch (error) {
    return incompatible(
      `the running harness cannot be read (${errorName(error)})`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Both the program that runs and the program the record names must be the release's. */
function harnessProblem(
  record: InstallationRecord,
  expected: string,
  at: Place,
): Refusal | undefined {
  if (record.harness.digest !== expected)
    return incompatible("the installation record names another harness build");
  const running = runningProgram(at.running.executable);
  if (!running.ok) return running;
  if (running.value.digest !== expected)
    return incompatible("the running harness is not the installed one");
  const recorded = withTrusted(
    record.harness.path,
    "the installed harness",
    at.caller,
    (fd, stat) =>
      stat.dev === running.value.dev && stat.ino === running.value.ino
        ? running.value.digest
        : digestOfOpen(fd),
  );
  if (!recorded.ok) return recorded;
  return recorded.value === expected
    ? undefined
    : incompatible("the installed harness was changed after the install");
}

/** The manifest the record names, when its bytes and signature are the recorded ones. */
function recordedManifest(
  record: InstallationRecord,
  caller: Caller,
): Outcome<ReleaseManifest> {
  const bytes = readTrusted(
    record.manifest.path,
    "the release manifest",
    caller,
  );
  if (!bytes.ok) return bytes;
  if (digestOf(bytes.value) !== record.manifest.digest)
    return incompatible("the release manifest was changed after the install");
  const key = trustedKey(record.trustedKey);
  return key.ok ? readManifest(bytes.value, key.value) : key;
}

export function readRecord(
  path: string,
  caller: Caller,
): Outcome<InstallationRecord> {
  const bytes = readTrusted(path, "the installation record", caller);
  return bytes.ok ? parseRecord(bytes.value.toString("utf8")) : bytes;
}

/** The installed set when every byte of it is the tested one. */
export function readInstalled(at: Place): Outcome<Installed> {
  const record = readRecord(at.recordPath, at.caller);
  if (!record.ok) return record;
  const manifest = recordedManifest(record.value, at.caller);
  if (!manifest.ok) return manifest;
  if (
    manifest.value.sequence !== record.value.sequence ||
    manifest.value.harness.version !== record.value.harness.version
  )
    return incompatible("the installation record names another release");
  const build = buildDigest(manifest.value, at.running.platform);
  if (!build.ok) return build;
  const problem = harnessProblem(record.value, build.value, at);
  return problem ?? ok({ record: record.value, manifest: manifest.value });
}

/** Why one tool's plugin is not the plugin the release was tested with. */
export function toolDrift(
  manifest: ReleaseManifest,
  tool: RequestedTool,
): Refusal | undefined {
  const locked = manifest.tools.find((entry) => entry.id === tool.id);
  if (locked === undefined)
    return incompatible(`the release did not test the ${tool.id} plugin`);
  const found = pluginTreeDigest(tool.pluginRoot);
  if (!found.ok) return found;
  return found.value === locked.pluginDigest
    ? undefined
    : incompatible(
        `the ${tool.id} plugin at ${tool.pluginRoot} is not the one tested with this harness`,
      );
}

/** The digest of the program at `path` as it is now; a link is followed to its file. */
export function programDigest(path: string, what: string): Outcome<string> {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    return ok(digestOfOpen(fd));
  } catch (error) {
    return incompatible(
      `${what} at ${path} cannot be read (${errorName(error)})`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Why one installed tool's program is not the one the install pinned. */
export function programDrift(tool: InstalledTool): Refusal | undefined {
  const found = programDigest(tool.program, tool.id);
  if (!found.ok) return found;
  return found.value === tool.programDigest
    ? undefined
    : incompatible(
        `the ${tool.id} program at ${tool.program} changed after the install`,
      );
}

/** Every way the installed tools drifted from the release's lockfile and from the programs the install pinned. */
export const driftedTools = ({ record, manifest }: Installed): Refusal[] =>
  record.tools.flatMap((tool) =>
    [toolDrift(manifest, tool), programDrift(tool)].flatMap(
      (drift) => drift ?? [],
    ),
  );

/** Managed work needs at least one tool, and each installed one exactly as tested and pinned. */
export function managedProblem(installed: Installed): Refusal | undefined {
  return installed.record.tools.length === 0
    ? incompatible("no agent tool is installed for managed work")
    : driftedTools(installed)[0];
}

/** Whether a program the record names is still there to start. */
export function programProblem(
  path: string,
  what: string,
): Refusal | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() && (stat.mode & 0o111) !== 0
      ? undefined
      : incompatible(`${what} at ${path} is not a program`);
  } catch (error) {
    return incompatible(`${what} at ${path} is missing (${errorName(error)})`);
  }
}
