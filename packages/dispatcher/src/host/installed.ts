// Scope: which packages this host runs, as the dispatcher reports them during
// a rolling upgrade. The dispatcher measures its own program. The rest is what
// the installation record names, held to the signed list of that release.
import { join } from "node:path";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import {
  installedProgram,
  installedRelease,
} from "../../../../plugin/runtime/standalone-harness-release.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig } from "./config.ts";

const wrong = (what: string) =>
  new EnrollmentFailure("invalid-arguments", what);

/** What the installation record names, once every file of it was checked.
 * `dispatcher` is the digest this program measured of itself. */
export function measureInstalled(
  installation: string,
  dispatcher: string,
): InstalledPackages {
  const installed = installedRelease(installation, null);
  if (!installed.ok) throw wrong(installed.failure.reason);
  const program = installedProgram(installed.value, null);
  if (!program.ok) throw wrong(program.failure.reason);
  const { record, list } = installed.value;
  const { tools, tree } = list.parts.plugin;
  const unlisted = record.tools.find(({ id }) => !tools.includes(id));
  if (unlisted)
    throw wrong(`The installed release has no plugin for ${unlisted.id}`);
  return {
    platform: `${process.platform}-${process.arch}`,
    dispatcher: `sha256:${dispatcher}`,
    // One release of the harness has a build for each platform. Its manifest
    // names all of them, so the same release has one digest everywhere.
    harness: record.manifest.digest,
    plugins: Object.fromEntries(record.tools.map(({ id }) => [id, tree])),
  };
}

/** What the process that serves this host now reported. */
interface Report {
  readonly incarnation: string;
  readonly installed: InstalledPackages;
}

const reportFile = ({ state, instance }: HostConfig) =>
  join(state, `${instance}.installed.json`);

export const keepReport = (config: HostConfig, report: Report) =>
  writePrivate(reportFile(config), JSON.stringify(report));

/** Only this program writes the file, whole or not at all, and the Hub reads
 * the packages closely, so only the outline is checked. */
const isReport = (value: unknown): value is Report =>
  typeof value === "object" &&
  value !== null &&
  "incarnation" in value &&
  "installed" in value &&
  typeof value.installed === "object";

export function readReport(config: HostConfig): Report | undefined {
  const text = readPrivate(reportFile(config));
  const value: unknown = text === undefined ? undefined : JSON.parse(text);
  return isReport(value) ? value : undefined;
}
