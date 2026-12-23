/**
 * Record an item's predicted footprint, the paths its change is expected to
 * touch, as a `tracker-footprint` record on the item.
 *
 * Usage:
 *     jig skill do-item write-footprint <issue-key> --source <pickup|scout|filing>
 *         (--paths <file> | --diff) [--base <ref>] [--dry-run]
 *
 * `--paths` names a file of repository paths, one per line (a directory ends
 * in `/`, or is one in the working tree; blank lines and `#` comments are
 * skipped). `--diff` takes the workspace's change against the base instead,
 * tracked and untracked, as `change-areas`' resolver reads it. `--base` is
 * the ref the prediction read, `<remote>/<base branch>` by default; its
 * commit is recorded. The areas are the catalog areas the paths' files match
 * directly. A changed file whose name a footprint cannot carry (a glob
 * character) stands as its nearest parent directory that it can. A `pickup`
 * record includes the harness, session or process id when available, and
 * workspace digest. `--dry-run` prints the payload and writes nothing. The
 * payload is also valid input to `tracker.ts footprint <KEY> --input`.
 *
 * Exits: 0 written (or printed); 2 usage, or a path or base it cannot use,
 * nothing written; 3 no path to record, nothing written; 1 any other
 * failure; 5 to 11 a failed call to the tracker, by its failure class, as
 * `tracker.ts` exits.
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import {
  consumerRoot,
  remoteName,
} from "../../../../../plugin/shared/consumer.ts";
import { recordKind } from "../../../../../plugin/shared/records/registry.ts";
import {
  baseBranch,
  baseBranchUnknown,
} from "../../../../../plugin/shared/drive/overlay.ts";
import { defaultGitRunner } from "../../../../../plugin/shared/change-areas/resolve.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { pickupObservation } from "../../shared/pickup/pickup-holder.ts";
import type { PickupHolder } from "../../../../../plugin/shared/records/pickup-holder-shape.ts";
import {
  boundedInput,
  ownCatalog,
  predictionRecord,
} from "./lib/footprint-ops.ts";
import {
  type Prediction,
  PredictionError,
  predictFootprint,
  WRITER_SOURCES,
  type WriterSource,
} from "./lib/footprint-writer.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";
import { failureExit } from "../../shared/pickup/failure-exit.ts";

const USAGE =
  "usage: jig skill do-item write-footprint <issue-key> --source <pickup|scout|filing> (--paths <file> | --diff) [--base <ref>] [--dry-run]";

export interface WriteDeps {
  tracker: () => Pick<Tracker, "writeFootprint">;
  readPaths: (path: string) => Promise<string>;
  defaultBase: () => Promise<string>;
  predict: typeof predictFootprint;
  root: () => string;
}

async function readPathsFile(path: string): Promise<string> {
  try {
    return await boundedInput(path);
  } catch (cause) {
    throw new PredictionError(
      "input",
      `the paths file cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

async function defaultBaseRef(): Promise<string> {
  const root = consumerRoot();
  const remote = remoteName(root);
  const branch = await baseBranch(root, 30);
  if (branch === null)
    throw new PredictionError("input", baseBranchUnknown(remote));
  return `${remote}/${branch}`;
}

const defaultDeps: WriteDeps = {
  tracker: openTracker,
  readPaths: readPathsFile,
  defaultBase: defaultBaseRef,
  predict: predictFootprint,
  root: consumerRoot,
};

function usage(message: string): number {
  console.error(message.includes("usage:") ? message : `${message}\n${USAGE}`);
  return 2;
}

interface WriteRequest {
  key: string;
  source: WriterSource;
  pathsFile: string | undefined;
  baseFlag: string | undefined;
  diff: boolean;
  dryRun: boolean;
}

function parseRequest(argv: string[]): WriteRequest | number {
  const parsed = parseArgs(argv, {
    flags: ["diff", "dry-run"],
    values: ["source", "paths", "base"],
    usage: USAGE,
  });
  if (!parsed.ok) return usage(parsed.message);
  const { flags, values, positional: key } = parsed.args;
  if (!recordKind("tracker-footprint")?.key?.test(key))
    return usage(`expected an item key like #123 or ENG-123, got ${key}`);
  const source = values.get("source");
  if (!WRITER_SOURCES.includes(source as WriterSource))
    return usage("give --source pickup, scout or filing");
  const pathsFile = values.get("paths");
  if ((pathsFile === undefined) === !flags.has("diff"))
    return usage("give exactly one of --paths <file> and --diff");
  return {
    key,
    source: source as WriterSource,
    pathsFile,
    baseFlag: values.get("base"),
    diff: flags.has("diff"),
    dryRun: flags.has("dry-run"),
  };
}

async function predictRequest(
  request: WriteRequest,
  deps: WriteDeps,
): Promise<Prediction & { holder?: PickupHolder }> {
  const baseRef = request.baseFlag ?? (await deps.defaultBase());
  const paths =
    request.pathsFile === undefined
      ? ("diff" as const)
      : { list: await deps.readPaths(request.pathsFile) };
  const root = deps.root();
  const observed =
    request.source === "pickup" ? await pickupObservation(root) : undefined;
  const holder = observed?.holder;
  const prediction = deps.predict(
    { key: request.key, source: request.source, baseRef, paths },
    {
      git: defaultGitRunner,
      catalog: ownCatalog,
      session: () => observed?.session ?? "unknown",
      root,
    },
  );
  return holder === undefined ? prediction : { ...prediction, holder };
}

export async function main(
  argv: string[],
  deps: WriteDeps = defaultDeps,
): Promise<number> {
  const request = parseRequest(argv);
  if (typeof request === "number") return request;
  const { key } = request;
  let prediction: Awaited<ReturnType<typeof predictRequest>>;
  try {
    prediction = await predictRequest(request, deps);
  } catch (error) {
    if (!(error instanceof PredictionError)) {
      console.error(
        `ERROR: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
    console.error(error.message);
    return error.code === "nothing" ? 3 : 2;
  }
  try {
    const record = predictionRecord(key, prediction);
    if (request.dryRun) {
      console.log(formatJson(prediction));
      return 0;
    }
    await deps.tracker().writeFootprint(record);
  } catch (error) {
    const { code, line } = failureExit(error);
    console.error(line);
    return code;
  }
  console.log(
    JSON.stringify({
      issue: key,
      written: true,
      source: prediction.source,
      base: prediction.base,
      paths: prediction.paths.length,
      areas: prediction.areas,
    }),
  );
  return 0;
}
