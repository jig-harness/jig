// Scope: whether the harness of the agents' account is still exactly what an
// install would put there. Installing it again empties the list of dependency
// directories that the machine owner allowed, so a matching one is left alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { digestOf } from "../../packages/harness/src/digest.ts";
import { REFRESH_COMMAND } from "../../packages/harness/src/install-args.ts";
import { installationRevision } from "../../packages/harness/src/installed.ts";
import { trustedKey } from "../../packages/harness/src/manifest.ts";
import {
  type InstallationRecord,
  parseRecord,
} from "../../packages/harness/src/record.ts";
import type { Runner, RunOptions } from "./commands.ts";

const GITHUB = [{ host: "github.com", apiBase: "https://api.github.com" }];

export interface WantedHarness {
  /** The compiled harness and the signed release it is part of. */
  readonly program: string;
  readonly release: string;
  readonly tool: {
    readonly id: string;
    readonly pluginRoot: string;
    readonly program: string;
  };
  readonly git: string;
  readonly gh: string;
  readonly bun: string;
}

/** An installed harness that matches in every part. */
export interface MatchingHarness {
  /** The dependency directories that the machine owner allowed. */
  readonly allowed: readonly string[];
  /** The files beside the harness that could not be written again, and why. */
  readonly failures: readonly string[];
}

/** What could not be written again beside the harness, or undefined when the
 * harness would not start as it is. The release's own program says so: as the
 * agents' account it checks the record, the harness and the manifest, with
 * their bytes, owner, mode and links, and the plugin and the agent tool. Then
 * it writes again what an install writes beside the harness. */
function checkInstalled(
  runner: Runner,
  record: InstallationRecord,
  { program, bun }: WantedHarness,
  asAgents: RunOptions,
): readonly string[] | undefined {
  const ran = runner(
    [program, REFRESH_COMMAND, installationRevision(record), "--bun", bun],
    asAgents,
  );
  if (ran.exitCode !== 0) return undefined;
  const results: unknown = JSON.parse(ran.stdout);
  if (!Array.isArray(results)) return undefined;
  return results
    .filter(isRecord)
    .filter(({ outcome }) => outcome === "failed")
    .map(({ target, detail }) => `${target}: failed (${detail})`);
}

/** The installed harness when it matches in every part, or undefined when it
 * has to be installed. */
export function matchingHarness(
  runner: Runner,
  recordText: string | undefined,
  wanted: WantedHarness,
  asAgents: RunOptions,
): MatchingHarness | undefined {
  const parsed = recordText === undefined ? undefined : parseRecord(recordText);
  if (!parsed?.ok) return undefined;
  const record = parsed.value;
  const expectedKey = trustedKey(
    readFileSync(join(wanted.release, "release.pub"), "utf8"),
  );
  if (!expectedKey.ok) return undefined;
  const matches = isDeepStrictEqual(
    {
      key: record.trustedKey,
      harness: record.harness.digest,
      manifest: record.manifest.digest,
      tools: record.tools.map(({ id, pluginRoot, program }) => ({
        id,
        pluginRoot,
        program,
      })),
      programs: record.programs,
      forges: record.forges,
    },
    {
      key: expectedKey.value.text,
      harness: digestOf(readFileSync(wanted.program)),
      manifest: digestOf(readFileSync(join(wanted.release, "manifest.json"))),
      tools: [wanted.tool],
      programs: { git: wanted.git, gh: wanted.gh },
      forges: GITHUB,
    },
  );
  const failures = matches
    ? checkInstalled(runner, record, wanted, asAgents)
    : undefined;
  return failures && { allowed: record.dependencyDirs ?? [], failures };
}
