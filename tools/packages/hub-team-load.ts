#!/usr/bin/env bun
/**
 * Put the load of a whole Team on one installed Hub and say whether it kept to
 * its targets. What the run proves is in tools/packages/README.md.
 *
 * Usage: bun tools/packages/hub-team-load.ts [--small] [--out <file>]
 *
 * --small runs a few hosts for a few seconds. Its times prove nothing, so it
 * answers for the counts alone.
 *
 * Exits 0 when every target and count holds, 1 when one does not, and 2 when
 * the run did not reach its end.
 */
import { writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  EvidenceError,
  findRoot,
  packageDigests,
  listPackages,
} from "./evidence.ts";
import {
  countProblems,
  type Profile,
  SMALL,
  targetResults,
  TEAM,
  timeProblems,
} from "./hub-team-load/profile.ts";
import type { Measured } from "./hub-team-load/run.ts";
import { generateProtocol } from "./hub-server-install.ts";

/** Loaded when the generated protocol is there, which a checkout may lack. */
const RUN = join(import.meta.dirname, "hub-team-load/run.ts");
const USAGE =
  "usage: bun tools/packages/hub-team-load.ts [--small] [--out <file>]";

/** The verdict on one run, with all that it measured. */
export function reportOf(
  profile: Profile,
  { times, counts, costs }: Measured,
  about: object,
) {
  const problems = [
    ...(profile === TEAM ? timeProblems(times) : []),
    ...countProblems(counts),
  ];
  return {
    ok: problems.length === 0,
    problems,
    ...about,
    profile,
    targets: targetResults(times),
    counts,
    costs,
  };
}

function commitOf(root: string) {
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "--no-pager", ...args], { cwd: root });
    if (run.exitCode !== 0)
      throw new EvidenceError(
        `git ${args[0]}: ${run.stderr.toString().trim()}`,
      );
    return run.stdout.toString().trim();
  };
  return {
    commit: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain") !== "",
  };
}

async function main(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: { small: { type: "boolean" }, out: { type: "string" } },
    },
    USAGE,
  );
  if (values.out === "")
    throw new EvidenceError(`--out needs a value\n${USAGE}`);
  const profile = values.small ? SMALL : TEAM;
  const root = findRoot(import.meta.dirname);
  const about = {
    startedAt: Temporal.Now.instant().toString({ smallestUnit: "second" }),
    source: commitOf(root),
    packages: packageDigests(root, listPackages(root)).digests,
    machine: {
      threads: cpus().length,
      loadAverage: loadavg().map((load) => Math.round(load * 10) / 10),
      platform: `${process.platform}-${process.arch}`,
      bun: Bun.version,
    },
  };
  await generateProtocol();
  const { runLoad }: typeof import("./hub-team-load/run.ts") = await import(
    RUN
  );
  const began = performance.now();
  const measured = await runLoad(profile);
  const report = reportOf(profile, measured, {
    ...about,
    wallMs: Math.round(performance.now() - began),
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeFileSync(resolve(values.out), text);
  process.stdout.write(text);
  return report.ok ? 0 : 1;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
