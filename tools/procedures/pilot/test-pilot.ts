/**
 * Set-up for the tests of the pilot's two procedures: the study and the pinned
 * catalog as they stand beside this file, resolved under a test host's grants,
 * and one replay of either over a case frozen from a scratch repository.
 */
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import { Defect, type Outcome } from "../../../plugin/shared/outcome.ts";
import type { CaseSnapshot, CheckRunner } from "../contract.ts";
import type { EvidenceReader } from "../readers.ts";
import {
  resolveStudyProcedures,
  toProcedureInstance,
} from "../resolve/resolve.ts";
import {
  type ProcedureInstance,
  prepareRun,
  type RunReport,
  runPrepared,
} from "../run.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { buildSnapshot } from "../snapshot.ts";
import { openAttempts } from "../spend.ts";
import { REPOSITORY, type TestHost } from "../test-host.ts";
import { STUDY } from "../test-judge.ts";
import { type Comparison, scratch, scratchRepo } from "../test-repo.ts";

/** The study's two instances. */
export type PilotInstance = "service-tests" | "machine-defaults";

const PIN = "0".repeat(40);

/** The value of an outcome that must have succeeded. */
export function settled<T>(outcome: Outcome<T>): T {
  if (!outcome.ok)
    throw new Defect(`${outcome.failure.code}: ${outcome.failure.reason}`);
  return outcome.value;
}

/** Let `host` run both instances. */
export function grantPilot(host: TestHost): void {
  host.grant((doc) => {
    const instances = doc.repositories[REPOSITORY]?.instances;
    const granted = instances?.["service-tests"];
    if (instances === undefined || granted === undefined)
      throw new Defect("the test host grants no instance");
    instances["machine-defaults"] = structuredClone(granted);
  });
}

/** What the study makes of one instance, and the readers it requires. */
export interface ResolvedPilot {
  instance: ProcedureInstance;
  required: readonly string[];
}

/** Resolve one instance of the study, its catalog pinned to a commit made now from `catalog/`. */
export async function pilotProcedure(
  host: TestHost,
  id: PilotInstance,
): Promise<ResolvedPilot> {
  const catalog = scratchRepo({ name: "maintenance" });
  cpSync(join(import.meta.dir, "catalog"), catalog.dir, { recursive: true });
  const revision = catalog.commit("the pilot's catalog");
  const study = scratch("pilot-study");
  cpSync(join(import.meta.dir, "study"), study, { recursive: true });
  const studyFile = join(study, "study.yaml");
  writeFileSync(
    studyFile,
    readFileSync(studyFile, "utf8").replace(PIN, revision),
  );
  const [resolved] = settled(
    await resolveStudyProcedures({
      repository: REPOSITORY,
      studyFile,
      instanceId: id,
      catalogs: [{ repository: "example/maintenance", gitDir: catalog.gitDir }],
      policy: {
        grants: host.sources,
        runnerConfined: true,
        sourceAuthorization: {
          authorizeSource: (repository, pinned) =>
            repository === "example/maintenance" && pinned === revision
              ? { allowed: true }
              : { allowed: false, reason: "not the pilot's catalog" },
        },
      },
    }),
  );
  if (resolved === undefined) throw new Defect(`no instance ${id}`);
  return {
    instance: settled(toProcedureInstance(resolved)),
    required: resolved.requested.executableSettings.context,
  };
}

/** Freeze `change` as case `name` with what `readers` find in it. */
export async function pilotCase(
  name: string,
  { repo, base, head }: Comparison,
  { instance, required }: ResolvedPilot,
  readers: readonly EvidenceReader[],
  {
    policy,
    scope,
    signal,
  }: { policy: SanitizePolicy; scope: string; signal?: AbortSignal },
): Promise<CaseSnapshot> {
  return settled(
    await buildSnapshot(
      {
        study: STUDY,
        instance: instance.id,
        case: name,
        repository: REPOSITORY,
        base,
        head,
        scope,
        observedAt: "2026-12-16T00:00:00Z",
        required: [...required],
      },
      { gitDir: repo.gitDir, repository: REPOSITORY },
      readers,
      policy,
      signal,
    ),
  );
}

/** Run the check and then the judge over `cases`, in their order. */
export async function replayPilot(
  host: TestHost,
  instance: ProcedureInstance,
  cases: readonly CaseSnapshot[],
  runner: CheckRunner,
  policy: SanitizePolicy,
): Promise<RunReport> {
  const prepared = settled(
    prepareRun({
      study: STUDY,
      instance,
      cases,
      grants: host.sources,
      runner: runner.identity,
      policy,
      runMs: 110_000,
    }),
  );
  const attempts = settled(openAttempts(host.store));
  return withLedgerPath(host.ledger, () =>
    runPrepared(prepared, { attempts, runner }),
  );
}
