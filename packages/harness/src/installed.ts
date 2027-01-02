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
  isEarlierRecord,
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
    return incompatible(
      `the running harness is not the installed one: release ${record.sequence} is in force, and when it was switched to just now, running this again starts it`,
    );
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
  if (!bytes.ok) return bytes;
  const body = bytes.value.toString("utf8");
  return isEarlierRecord(body)
    ? incompatible(installAnew(path))
    : parseRecord(body);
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
  const { plugin, dispatcher } = manifest.value.parts;
  if (
    plugin.tree !== record.value.plugin.digest ||
    dispatcher.tree !== record.value.dispatcher.digest
  )
    return incompatible(
      "the installation record names another plugin or dispatcher",
    );
  const build = programFile(manifest.value, at.running.platform);
  if (!build.ok) return build;
  const problem =
    harnessProblem(record.value, build.value.digest, at) ??
    fitProblem(manifest.value);
  return problem ?? ok({ record: record.value, manifest: manifest.value });
}

/** Why the release may not start this tool, or `undefined`. */
export const testedProblem = (
  { parts }: ReleaseManifest,
  { id }: Pick<RequestedTool, "id">,
): Refusal | undefined =>
  parts.plugin.tools.includes(id)
    ? undefined
    : incompatible(`the release did not test the ${id} plugin`);

/**
 * Why the agent tool's own copy of the plugin is not the one the release was
 * tested with. That copy serves a person's sessions; work from a hub uses
 * the copy in the release's folder.
 */
export function toolDrift(
  manifest: ReleaseManifest,
  tool: RequestedTool,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const { plugin } = manifest.parts;
  const untested = testedProblem(manifest, tool);
  if (untested !== undefined) return untested;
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

/** Why `jig`'s own copy of the plugin is not the one of the release, or `undefined`. */
export function ownPluginDrift(
  { record }: Pick<Installed, "record">,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  const { path, digest } = record.plugin;
  const found = pluginTreeDigest(path, checkpoint);
  if (!found.ok) return found;
  return found.value === digest
    ? undefined
    : incompatible(`jig's own plugin at ${path} was changed after the install`);
}

/** The tool as it does work with this release: it loads `jig`'s own copy of the plugin. */
export const withOwnPlugin = (
  tool: InstalledTool,
  { plugin }: Pick<InstallationRecord, "plugin">,
): InstalledTool => ({ ...tool, pluginRoot: plugin.path });

/** Why one installed tool may not do work: the release did not test it, the plugin for that work changed, or its program did. */
export function toolSetDrift(
  installed: Installed,
  tool: InstalledTool,
  checkpoint?: Checkpoint,
): Refusal | undefined {
  return (
    testedProblem(installed.manifest, tool) ??
    ownPluginDrift(installed, checkpoint) ??
    programDrift(tool, checkpoint)
  );
}

/** Every reason why an installed tool's own program may not do work. */
export const driftedPrograms = (
  { record, manifest }: Installed,
  checkpoint?: Checkpoint,
): Refusal[] =>
  record.tools.flatMap(
    (tool) =>
      testedProblem(manifest, tool) ?? programDrift(tool, checkpoint) ?? [],
  );

/** Every reason why an installed tool may not do work. */
export const driftedTools = (
  installed: Installed,
  checkpoint?: Checkpoint,
): Refusal[] => [
  ...[ownPluginDrift(installed, checkpoint) ?? []].flat(),
  ...driftedPrograms(installed, checkpoint),
];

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
