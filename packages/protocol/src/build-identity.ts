// Scope: which build a program is. A part of a release says the version and
// the source commit it was built under. One built from a checkout says its
// commit and never a release's number, and one that runs from its source, or
// was built for a test, says that nothing was recorded. The build writes this
// in (tools/packages/build-package.ts); the package manifests stay at 0.0.0.
declare const __JIG_BUILD__: Build | undefined;

export interface Build {
  /** The release's version, or null for a build from a checkout. */
  readonly version: string | null;
  /** The source commit, or null when none was recorded. */
  readonly commit: string | null;
  /** Whether the checkout held changes that the commit does not. */
  readonly changed: boolean;
}

const UNRECORDED: Build = { version: null, commit: null, changed: false };

/** The build of the program this code is part of. */
export const BUILD: Build =
  typeof __JIG_BUILD__ === "undefined" ? UNRECORDED : __JIG_BUILD__;

/** The version written where a build from a checkout needs one: no release ever has it. */
export const DEVELOPMENT_VERSION = "0.0.0-dev";

/** The version as a list, a record and a package's manifest hold it. */
export const versionOf = ({ version, commit, changed }: Build): string =>
  version ??
  `${DEVELOPMENT_VERSION}${commit === null ? "" : `.g${commit}`}${changed ? ".changed" : ""}`;

/** Whether `version` is a release's number. */
export const isReleased = (version: string): boolean =>
  /^\d+\.\d+\.\d+$/.test(version);

/** What a person reads: `jig 0.500.0 (commit …, protocol 1)`, and no number for a build from a checkout. */
export function buildLine(name: string, protocol: number, build = BUILD) {
  const source =
    build.commit === null
      ? "commit not recorded"
      : `commit ${build.commit}${build.changed ? " with uncommitted changes" : ""}`;
  return `${name} ${build.version ?? "built from a checkout"} (${source}, protocol ${protocol})`;
}
