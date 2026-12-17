// Scope: the release lines of the boundary map held to the packages that
// exist: each package belongs to exactly one line, a line names only real
// packages, two lines never share a tag prefix, and an internal package (a
// line with no tag prefix) defines nothing that builds for release. Pure.
import type { Finding } from "../../lib/findings.ts";
import { MAP_PATH, type Snapshot } from "./boundaries.ts";

/** Scripts an internal package must not define: it releases nothing. */
export const RELEASE_SCRIPTS = ["build", "sign", "publish"];

const finding = (rule: string, problem: string, remedy: string): Finding => ({
  rule,
  file: MAP_PATH,
  problem,
  remedy,
});

/** Packages missing from every line, or named by two. */
function membershipProblems(snap: Snapshot): Finding[] {
  const lines = Object.entries(snap.map.lines);
  return snap.packages.flatMap((pkg) => {
    const owners = lines
      .filter(([, line]) => line.packages.includes(pkg.name))
      .map(([name]) => name);
    if (owners.length === 1) return [];
    return [
      owners.length === 0
        ? finding(
            "line-unassigned",
            `package ${pkg.name} is in no release line`,
            "name it in one line of `lines`",
          )
        : finding(
            "line-duplicate",
            `package ${pkg.name} is in ${owners.length} lines (${owners.join(", ")})`,
            "keep it in exactly one line",
          ),
    ];
  });
}

/** Lines naming a package that does not exist, and tag prefixes two lines share. */
function lineProblems(snap: Snapshot): Finding[] {
  const known = new Set(snap.packages.map((p) => p.name));
  const out: Finding[] = [];
  const prefixes = new Map<string, string>();
  for (const [name, line] of Object.entries(snap.map.lines)) {
    for (const pkg of line.packages)
      if (!known.has(pkg))
        out.push(
          finding(
            "line-unknown-package",
            `line ${name} names ${pkg}, which is not a workspace package`,
            "remove it from the line or add the package",
          ),
        );
    if (line.tagPrefix === null) continue;
    const other = prefixes.get(line.tagPrefix);
    if (other)
      out.push(
        finding(
          "line-prefix-shared",
          `lines ${other} and ${name} share the tag prefix ${line.tagPrefix}`,
          "give each line its own tag prefix",
        ),
      );
    else prefixes.set(line.tagPrefix, name);
  }
  return out;
}

/** Internal packages (a null tag prefix) that define a script that releases. */
function internalProblems(snap: Snapshot): Finding[] {
  const internal = new Set(
    Object.values(snap.map.lines)
      .filter((line) => line.tagPrefix === null)
      .flatMap((line) => line.packages),
  );
  return snap.packages
    .filter((pkg) => internal.has(pkg.name))
    .flatMap((pkg) =>
      pkg.scripts
        .filter((script) => RELEASE_SCRIPTS.includes(script))
        .map((script) =>
          finding(
            "line-internal-release-script",
            `internal package ${pkg.name} defines the ${script} script; it has no release line`,
            "remove the script, or give the package a line with a tag prefix",
          ),
        ),
    );
}

/** Every way the release lines disagree with the packages. */
export function releaseLineProblems(snap: Snapshot): Finding[] {
  return [
    ...membershipProblems(snap),
    ...lineProblems(snap),
    ...internalProblems(snap),
  ];
}
