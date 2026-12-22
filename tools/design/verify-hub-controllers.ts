#!/usr/bin/env bun
/**
 * Verify the hosted Hub's test-only controller inventory
 * (design/hub-controllers/):
 *
 * 1. the coverage map joins cleanly to the registry, the catalog, the storage
 *    map, the verification matrix, the contract cases and the Lean model;
 * 2. every cutover Hub call signature is exercised end to end in test mode on
 *    every endpoint it has, and every delivery is written and read;
 * 3. every signature sent to a listener that does not serve it is refused,
 *    and a request the binding refuses answers with the binding's own code;
 * 4. the same route table in production mode answers no success and
 *    advertises nothing;
 * 5. deferred, retired and non-Hub signatures are absent in both modes;
 * 6. nothing under `packages/` or `plugin/` imports a test-only module.
 *
 * `--root` names the tree whose design documents are checked; the generated
 * audience bindings and the recorded samples come from this checkout.
 *
 * Usage: bun tools/design/verify-hub-controllers.ts [--root <dir>] [--json]
 * Exits 0 when every check passes, 1 when one fails, 2 on a usage error.
 */
import { join, resolve } from "node:path";
import { cli, optionValue } from "../../lib/cli.ts";
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { loadCases } from "./hub-contract/cases.ts";
import {
  bindingCodec,
  ensureGenerated,
  loadBindings,
} from "./hub-controllers/codec.ts";
import {
  exerciseHub,
  buildSkeleton,
  type Rig,
} from "./hub-controllers/exercise.ts";
import { failureCatalog, refusalIssues } from "./hub-controllers/failures.ts";
import {
  definitionsOf,
  mountFixtures,
  type Samples,
} from "./hub-controllers/fixtures.ts";
import {
  type Inventory,
  owedByBatch,
  owedCaseRows,
  readInventory,
} from "./hub-controllers/inventory.ts";
import { isolationIssues } from "./hub-controllers/isolation.ts";
import {
  capabilityIssues,
  declaredCapabilities,
  exerciseAbsent,
  exerciseCoded,
  exerciseProduction,
  exerciseUnserved,
} from "./hub-controllers/refusals.ts";
import type { Signature } from "./hub-controllers/signatures.ts";
import { Tally } from "./hub-controllers/tally.ts";
import {
  definitionSamples,
  reportResult,
  timed,
} from "./verify-hub-contract.ts";

const CHECKOUT = resolve(import.meta.dir, "..", "..");
const CASES_DIR = "design/hub-contract-cases/cases";
/** Where the retired legacy routes were served. */
const LEGACY_LISTENER = "host";

export interface Options {
  /** The tree whose design documents are checked. */
  readonly root: string;
}

export interface Report {
  readonly failures: string[];
  readonly counts: Record<string, number>;
  /** The endpoint identity of each unit the exercise completed, once. */
  readonly exercised: readonly string[];
  /** What each batch still owes, by batch id. */
  readonly owed: Record<
    string,
    { rows: number; cases: number; proof: number; replay: number }
  >;
  readonly owedCases: readonly string[];
  readonly caseExceptions: readonly string[];
  readonly timings: Record<string, number>;
  readonly firstFailureMs: number | null;
  readonly elapsedMs: number;
}

/** The retired legacy routes the contract cases call, which nothing may register. */
function legacyRoutes(
  root: string,
  signatures: readonly Signature[],
): Rig["legacyRoutes"] {
  const retired = new Set(
    signatures.filter((s) => s.status === "retired").map((s) => s.opId),
  );
  return loadCases(join(root, CASES_DIR)).cases.flatMap((c) =>
    retired.has(c.operation.opId) && c.request.route
      ? [{ listener: LEGACY_LISTENER, route: c.request.route }]
      : [],
  );
}

/** The recorded samples, read once per definition set from this checkout, whatever `--root` says. */
const sampled = new Map<
  string,
  Promise<{ samples: Samples; found: string[] }>
>();

async function recordedSamples(
  signatures: readonly Signature[],
  tally: Tally,
): Promise<Samples> {
  const names = definitionsOf(signatures);
  const key = [...names].sort(byCodeUnit).join("\0");
  let promise = sampled.get(key);
  if (promise === undefined) {
    promise = (async () => {
      const found: string[] = [];
      const samples = await definitionSamples(CHECKOUT, names, found);
      return { samples, found };
    })();
    sampled.set(key, promise);
  }
  const { samples, found } = await promise;
  tally.fail(...found);
  return samples;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export async function buildRig(
  options: Options,
  inventory: Inventory,
  tally: Tally,
  timings: Record<string, number>,
): Promise<Rig | undefined> {
  let generated: string | undefined;
  try {
    generated = await timed(timings, "generate", () =>
      ensureGenerated(CHECKOUT),
    );
  } catch (error) {
    tally.fail(`generate: ${messageOf(error)}`);
    return undefined;
  }
  if (generated) {
    tally.fail(generated);
    return undefined;
  }
  let bindings: Awaited<ReturnType<typeof loadBindings>>;
  try {
    bindings = await timed(timings, "load bindings", () =>
      loadBindings(CHECKOUT),
    );
  } catch (error) {
    tally.fail(`load bindings: ${messageOf(error)}`);
    return undefined;
  }
  let samples: Samples;
  try {
    samples = await timed(timings, "samples", () =>
      recordedSamples(inventory.signatures, tally),
    );
  } catch (error) {
    tally.fail(`samples: ${messageOf(error)}`);
    return undefined;
  }
  let failures: ReturnType<typeof failureCatalog>;
  let wrong: string[];
  try {
    failures = failureCatalog(options.root);
    wrong = refusalIssues(failures);
  } catch (error) {
    tally.fail(`failure catalog: ${messageOf(error)}`);
    return undefined;
  }
  tally.fail(...wrong);
  if (wrong.length > 0) return undefined;
  let codec: ReturnType<typeof bindingCodec>;
  let legacy: Rig["legacyRoutes"];
  try {
    codec = bindingCodec(bindings);
    legacy = legacyRoutes(options.root, inventory.signatures);
  } catch (error) {
    tally.fail(`load bindings: ${messageOf(error)}`);
    return undefined;
  }
  return {
    signatures: inventory.signatures,
    bindings,
    samples,
    codec,
    failures,
    legacyRoutes: legacy,
  };
}

/** The test-mode phases: mount every fixture, exercise, then the refusals. */
async function testMode(
  rig: Rig,
  inventory: Inventory,
  tally: Tally,
  timings: Record<string, number>,
): Promise<void> {
  const skeleton = buildSkeleton(rig, "test");
  for (const { signature, mounting } of mountFixtures(
    skeleton,
    rig.signatures,
    rig.samples,
  ))
    if (mounting.status !== "mounted")
      tally.fail(`${signature.label}: its fixture was ${mounting.status}`);
  tally.fail(
    ...capabilityIssues(
      skeleton.advertised(),
      declaredCapabilities(inventory.coverage, rig.signatures),
    ),
  );
  await timed(timings, "exercise", () => exerciseHub(rig, skeleton, tally));
  await timed(timings, "refusals", () => {
    exerciseUnserved(rig, skeleton, tally);
    exerciseCoded(rig, skeleton, tally);
  });
}

/** Runs every phase against the design documents at `options.root`. */
export async function verifyHubControllers(options: Options): Promise<Report> {
  const started = performance.now();
  const tally = new Tally(started);
  const timings: Record<string, number> = {};
  const inventory = await timed(timings, "inventory", () =>
    readInventory(options.root),
  );
  tally.fail(...inventory.issues);
  tally.add("signatures", inventory.signatures.length);
  const rig = await buildRig(options, inventory, tally, timings);
  if (rig) {
    await testMode(rig, inventory, tally, timings);
    await timed(timings, "production", () => exerciseProduction(rig, tally));
    await timed(timings, "absent", () => exerciseAbsent(rig, tally));
  }
  const isolation = await timed(timings, "isolation", () =>
    isolationIssues(CHECKOUT),
  );
  tally.fail(...isolation.issues);
  tally.add("filesScanned", isolation.files);
  return {
    failures: tally.failures,
    counts: tally.counts,
    exercised: tally.exercised,
    owed: Object.fromEntries(owedByBatch(inventory.coverage)),
    owedCases: owedCaseRows(inventory.coverage).map(
      (row) => `${row.batch} ${row.id} ${row.name}`,
    ),
    caseExceptions: inventory.coverage.rows
      .filter((row) => row.cases.startsWith("exception: "))
      .map(
        (row) =>
          `${row.id} ${row.name}: ${row.cases.slice("exception: ".length)}`,
      ),
    timings,
    firstFailureMs: tally.firstFailureMs,
    elapsedMs: Math.round(performance.now() - started),
  };
}

function summary(report: Report): (phases: string, total: number) => string {
  return (phases, total) => {
    const c = report.counts;
    const owed = Object.entries(report.owed)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([b, o]) =>
          `${b}: ${o.rows} (cases ${o.cases}, proof ${o.proof}, replay ${o.replay})`,
      )
      .join("; ");
    return [
      `hub controllers: OK — ${c.signatures} signatures; ${c.endpoints} Hub endpoints: ${c.requests} requests and ${c.replies} replies, ${c.deliveries} deliveries and ${c.webhooks} webhooks exercised, ${c.eventCodecs ?? 0} event codec round trips, ${c.delegatedLocators} delegated checked by shared locator only; ${c.unservedRefused} unserved, ${c.codedRefused} coded, ${c.productionRefused} production and ${c.absentRefused} absent routes refused, ${c.mountRefused} mounts refused; ${c.filesScanned} files scanned for imports`,
      `rows and evidence owed per batch (batch: rows, cases, proof, replay): ${owed}`,
      `cutover Hub signatures owing cases: ${report.owedCases.length}`,
      ...report.owedCases,
      ...report.caseExceptions.map((row) => `case exception: ${row}`),
      `(${phases}; total ${total} ms)`,
    ].join("\n");
  };
}

const USAGE = "usage: verify-hub-controllers.ts [--root <dir>] [--json]";

async function main(args: string[]): Promise<number> {
  let root = CHECKOUT;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root") root = resolve(optionValue(args, i++, USAGE));
    else if (args[i] === "--json") json = true;
    else {
      console.error(USAGE);
      return 2;
    }
  }
  const started = performance.now();
  const report = await verifyHubControllers({ root });
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return report.failures.length === 0 ? 0 : 1;
  }
  const status = reportResult(
    "hub controllers",
    report,
    started,
    summary(report),
  );
  if (report.firstFailureMs !== null)
    console.error(`first failure after ${report.firstFailureMs} ms`);
  return status;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
