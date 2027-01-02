// Scope: the installed set, checked from its bytes before anything is
// started: the record, the manifest its key signed, the harness that is
// running, and each agent plugin. Nothing here reaches the network.
import { closeSync, statSync } from "node:fs";
import { openRegularFile } from "./bounded.ts";
import { digestOf, digestOfOpen } from "./digest.ts";
import {
  fitProblem,
  installAnew,
  isBeforeReleases,
  programFile,
  readManifest,
  type ReleaseManifest,
  trustedKey,
} from "./manifest.ts";
import { pluginTreeDigest } from "./plugin-tree.ts";
import {
  type InstallationRecord,
  type InstalledTool,
  parseRecord,
  recordText,
  type RequestedTool,
} from "./record.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  unavailableTool,
} from "./refusal.ts";
import { type Checkpoint, Stopped } from "./time.ts";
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
  const opened = openRegularFile(
    executable,
    "the running harness",
    undefined,
    true,
  );
  if (!opened.ok) return incompatible(opened.problem);
  try {
    const { dev, ino } = opened.stat;
    return ok({ digest: digestOfOpen(opened.fd), dev, ino });
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return incompatible(
      `the running harness cannot be read (${errorName(error)})`,
    );
  } finally {
    closeSync(opened.fd);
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
  { caller, recordPath }: Place,
): Outcome<ReleaseManifest> {
  const bytes = readTrusted(
    record.manifest.path,
    "the release manifest",
    caller,
  );
  if (!bytes.ok) return bytes;
  if (digestOf(bytes.value) !== record.manifest.digest)
    return incompatible("the release manifest was changed after the install");
  if (isBeforeReleases(bytes.value))
    return incompatible(installAnew(recordPath));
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

/** Identifies the contents of the record for a refresh started by the installer. */
export const installationRevision = (record: InstallationRecord): string =>
  digestOf(Buffer.from(recordText(record)));

/** Whether the installation record is still exactly the revision `expected`; a record that cannot be read is neither. */
export function stillRecordedRevision(
  at: Place,
  expected: string,
): Outcome<boolean> {
  const record = readRecord(at.recordPath, at.caller);
  return record.ok
    ? ok(installationRevision(record.value) === expected)
    : record;
}

/** The installed set when every byte of it is the tested one. */
export function readInstalled(at: Place): Outcome<Installed> {
  const record = readRecord(at.recordPath, at.caller);
  if (!record.ok) return record;
  const manifest = recordedManifest(record.value, at);
  if (!manifest.ok) return manifest;
  if (
    manifest.value.sequence !== record.value.sequence ||
    manifest.value.parts.jig.version !== record.value.harness.version
  )
    return incompatible("the installation record names another release");
  const build = programFile(manifest.value, at.running.platform);
  if (!build.ok) return build;
  const problem =
    harnessProblem(record.value, build.value.digest, at) ??
    fitProblem(manifest.value);
  return problem ?? ok({ record: record.value, manifest: manifest.value });
}

/** Why one tool's plugin is not the plugin the release was tested with. */
export function toolDrift(
  manifest: ReleaseManifest,
  tool: RequestedTool,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const { plugin } = manifest.parts;
  if (!plugin.tools.includes(tool.id))
    return incompatible(`the release did not test the ${tool.id} plugin`);
  const found = pluginTreeDigest(tool.pluginRoot, checkpoint);
  if (!found.ok) return found;
  return found.value === plugin.tree
    ? undefined
    : incompatible(
        `the ${tool.id} plugin at ${tool.pluginRoot} is not the one tested with this harness`,
      );
}

/** The digest of the program at `path` as it is now; a link is followed to its file. */
export function programDigest(
  path: string,
  what: string,
  checkpoint?: Checkpoint,
): Outcome<string> {
  const opened = openRegularFile(path, `${what} at ${path}`, undefined, true);
  if (!opened.ok) return incompatible(opened.problem);
  try {
    return ok(digestOfOpen(opened.fd, checkpoint));
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return incompatible(
      `${what} at ${path} cannot be read (${errorName(error)})`,
    );
  } finally {
    closeSync(opened.fd);
  }
}

/** Why one installed tool's program is not the one the install pinned. */
function programDrift(
  tool: InstalledTool,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const found = programDigest(tool.program, tool.id, checkpoint);
  if (!found.ok) return unavailableTool(found, tool.id);
  return found.value === tool.programDigest
    ? undefined
    : unavailableTool(
        incompatible(
          `the ${tool.id} program at ${tool.program} changed after the install`,
        ),
        tool.id,
      );
}

/** Why one installed tool is not the pinned program and tested plugin, or `undefined`. */
export function toolSetDrift(
  manifest: ReleaseManifest,
  tool: InstalledTool,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  return (
    toolDrift(manifest, tool, checkpoint) ?? programDrift(tool, checkpoint)
  );
}

/** Every way the installed tools drifted from the release's lockfile and from the programs the install pinned. */
export const driftedTools = (
  { record, manifest }: Installed,
  checkpoint?: Checkpoint,
): Refusal[] =>
  record.tools.flatMap((tool) => {
    const drift = toolSetDrift(manifest, tool, checkpoint);
    return drift ?? [];
  });

/** Managed work needs at least one tool, and each installed one exactly as tested and pinned. */
export function managedProblem(
  installed: Installed,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  return installed.record.tools.length === 0
    ? unavailableTool(
        incompatible("no agent tool is installed for managed work"),
        "agent-tools",
      )
    : driftedTools(installed, checkpoint)[0];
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
