/**
 * Capture a full plugin release for the hosted hub's workflow parity and
 * compare it with the handwritten workflow inventory
 * (design/hub-parity/README.md § The release baseline).
 *
 *   --release TAG   capture one release; the first captured is the pinned one
 *   --intervening   capture each release tag after the last captured one
 *   --check         reinstall every captured release and fail on any change
 */
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { readInventory, releaseProblems } from "./hub-parity/baseline.ts";
import {
  captureTags,
  checkReleases,
  ReleaseCaptureError,
  uncapturedTags,
} from "./hub-parity/capture.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const USAGE =
  "Usage: bun tools/design/capture-hub-release.ts (--release TAG | --intervening | --check) [--repo PATH] [--parity DIR]";

interface Values {
  release?: string;
  intervening?: boolean;
  check?: boolean;
}

/** The problems the chosen mode finds, capturing first where it captures. */
async function run(
  values: Values,
  repo: string,
  parity: string,
): Promise<string[]> {
  if (values.check) return await checkReleases(repo, parity);
  const tags = values.release ? [values.release] : uncapturedTags(repo, parity);
  for (const record of await captureTags(repo, parity, tags))
    console.log(
      `${record.tag}: ${record.workflows.length} workflows, digest ${record.digest}`,
    );
  return releaseProblems(parity, readInventory(parity));
}

function report(problems: string[], started: number): number {
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (problems.length === 0) {
    console.log(
      `hub release baseline: every captured release maps to the inventory (${seconds}s)`,
    );
    return 0;
  }
  console.error(
    [
      ...problems,
      `hub release baseline: ${problems.length} problem(s) (${seconds}s)`,
    ].join("\n"),
  );
  return 1;
}

async function main(): Promise<number> {
  const started = performance.now();
  const { values } = strictOptions(
    {
      args: process.argv.slice(2),
      options: {
        release: { type: "string" },
        intervening: { type: "boolean" },
        check: { type: "boolean" },
        repo: { type: "string" },
        parity: { type: "string" },
      },
    },
    USAGE,
  );
  const chosen = [values.release, values.intervening, values.check];
  if (chosen.filter(Boolean).length !== 1) throw new ReleaseCaptureError(USAGE);
  const repo = resolve(values.repo ?? ROOT);
  const parity = resolve(values.parity ?? join(repo, "design", "hub-parity"));
  return report(await run(values, repo, parity), started);
}

if (import.meta.main) cli(main);
