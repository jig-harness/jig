// Scope: which packages this host runs, as the dispatcher reports them during
// a rolling upgrade. The dispatcher measures its own program and the harness.
// The harness itself checks each plugin against its release before every order.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { HostConfig } from "./config.ts";

const wrong = (what: string, cause?: unknown) =>
  new EnrollmentFailure("invalid-arguments", what, cause);

function bytesOf(path: string, what: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw wrong(`${what} at ${path} cannot be read`, error);
  }
}

const digestOf = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function measured(path: string, expected: string, what: string): Buffer {
  const bytes = bytesOf(path, what);
  if (digestOf(bytes) !== expected)
    throw wrong(`${what} at ${path} is not the one the configuration names`);
  return bytes;
}

interface Installation {
  readonly harness: { readonly path: string };
  readonly manifest: { readonly path: string };
  readonly tools: readonly { readonly id: string }[];
}
interface Release {
  readonly manifest: {
    readonly parts: {
      readonly plugin: {
        readonly tools: readonly string[];
        readonly tree: string;
      };
    };
  };
}

/** What the harness's installation record names, measured against the digests
 * that this configuration expects. `dispatcher` is the digest this program
 * measured of itself. */
export function measureInstalled(
  { harness, installation = "" }: Pick<HostConfig, "harness" | "installation">,
  dispatcher: string,
): InstalledPackages {
  const read = (bytes: Buffer): unknown => JSON.parse(bytes.toString("utf8"));
  try {
    // The harness wrote and checks both files, so only their bytes are checked.
    const record = read(
      bytesOf(installation, "The installation record"),
    ) as Installation;
    measured(record.harness.path, harness.packageDigest, "The harness");
    const { manifest } = read(
      measured(
        record.manifest.path,
        harness.manifestDigest,
        "The harness's release manifest",
      ),
    ) as Release;
    // A release has one plugin, tested with each tool it names.
    const { plugin } = manifest.parts;
    const plugins = record.tools.map(({ id }) => {
      if (!plugin.tools.includes(id))
        throw wrong(`The harness's release lists no plugin for ${id}`);
      return [id, plugin.tree] as const;
    });
    return {
      platform: `${process.platform}-${process.arch}`,
      dispatcher: `sha256:${dispatcher}`,
      // One release of the harness has a build for each platform. Its manifest
      // names all of them, so the same release has one digest everywhere.
      harness: harness.manifestDigest,
      plugins: Object.fromEntries(plugins),
    };
  } catch (error) {
    if (error instanceof EnrollmentFailure) throw error;
    throw wrong("The installation record cannot be read", error);
  }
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
