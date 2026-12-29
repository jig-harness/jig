/**
 * Serialization's reads for one repository's tick: the change-area catalog
 * the repository's configuration names (`drive.change_areas_catalog`),
 * read from the default branch as the forge holds it, as the dispatch
 * section is, so a pull request cannot unserialize its own area; each open
 * pull request's changed files and, in a group of two or more, its
 * unresolved review threads. The catalog's text, as read, is handed on for
 * overlap (`overlap-observe.ts`). What it decides goes into the report, and
 * each hold that begins or ends this tick into the state database and the
 * outcome log (`serial-holds.ts`).
 */
import { isRecord } from "../../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  catalogFailed,
  type Contention,
  readContention,
  UNREAD_CONTENTION,
} from "../contention.ts";
import { catalogRefusal } from "../configuration-refusals.ts";
import type { ListedPr } from "../forge.ts";
import {
  type CloneReads,
  clonedBranchHead,
  clonedFile,
} from "../clone-reads.ts";
import {
  type FilesObservation,
  observePrFiles,
  summarizePrFiles,
} from "./pr-files.ts";
import { pickupResultPr } from "../pickup-arms.ts";
import type { ReadRecord } from "../launches.ts";
import { CUT_AT_BOUND, ended, heldRead, type TickBound } from "./bounded.ts";
import { settleHolds } from "../serial-holds.ts";
import type { DrivenPr, RepoReport, RepoTarget } from "../types.ts";
import { isoFromMs } from "../../../shared/time.ts";

/** What the forge gave the tick, as serialization reads it. */
export interface ForgeView {
  ok: boolean;
  openReadable: boolean;
  drives: readonly DrivenPr[];
  open: readonly ListedPr[];
  merged: ReadonlyArray<{ number: number }>;
  created: ReadonlyMap<number, string>;
  /** The changed files the hub's copy served, by pull request (`ForgeRead.filesHeld`). */
  filesHeld?: ReadonlyMap<number, string[]> | undefined;
}

/** `drive.change_areas_catalog` as configured; `null` when none is, `""` when it is not text. */
export function configuredCatalog(
  values: Record<string, unknown>,
): string | null {
  const drive = values.drive;
  const value = isRecord(drive) ? drive.change_areas_catalog : undefined;
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : "";
}

/** The configured catalog as a path on the default branch; `invalid` when it cannot name one. */
export function repositoryPath(value: string): Outcome<string, "invalid"> {
  if (
    value.trim() === "" ||
    value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) ||
    value.split("/").includes("..")
  )
    return failed(
      "invalid",
      "drive.change_areas_catalog must be a repository-relative path for the catalog to be read from the default branch",
    );
  return ok(value.replace(/^(\.\/)+/, ""));
}

/** Every drive unplaced because the reads were skipped; a deadline's skip is also a failed read, a low budget's stays quiet. */
function skippedContention(
  repo: RepoTarget,
  report: RepoReport,
  drives: readonly DrivenPr[],
  path: string,
  skipped: string,
  bound: TickBound | undefined,
): Contention {
  const cut = ended(bound);
  if (cut)
    report.records.push({
      record: "forge",
      source: `gh ${repo.slug}@${repo.defaultBranch}:${path}`,
      ok: false,
      detail: `the change-area catalog was not read, so no re-arm starts on a pull request whose serialized areas cannot be told: ${skipped}`,
      failure: CUT_AT_BOUND,
    });
  return catalogFailed({ drives }, skipped, cut ? CUT_AT_BOUND : undefined);
}

/** The catalog's record on the report: its own failure, or a failed read of a pull request's files or threads. */
function catalogRecord(
  where: string,
  contention: Contention,
): RepoReport["records"][number] {
  const failure = contention.readFailed?.failure;
  const detail =
    contention.failure !== undefined
      ? catalogRefusal(contention.failure)
      : contention.readFailed !== undefined
        ? "a pull request's changed files or review threads cannot be read, so its place in a serialized area cannot be told this tick"
        : `the change-area catalog serializes ${contention.report?.areas.join(", ") || "no area"}`;
  return {
    record: "forge",
    source: `gh ${where}`,
    ok: contention.failure === undefined && contention.readFailed === undefined,
    detail,
    ...(failure === undefined ? {} : { failure }),
  };
}

/** Why a tick that could read the catalog holds no text of it. */
function catalogUnread(path: string | null, contention: Contention): string {
  return path === null
    ? "the repository's configuration names no change-area catalog"
    : (contention.failure ?? "the change-area catalog was not read");
}

/**
 * Decide serialization for one repository, report it, and keep its holds.
 * Only the host that owns the repository writes the holds and their rows in
 * the outcome log; another host reads the same order and writes neither.
 * With `skipped`, the reasons its reads were skipped this tick, nothing is
 * read where a catalog is configured: every drive is unplaced with that
 * reason, so no re-arm starts on one whose area cannot be told, and no hold
 * begins or ends.
 */
export async function observeContention(
  repo: RepoTarget,
  values: Record<string, unknown>,
  report: RepoReport,
  forge: ForgeView & { heldElsewhere?: ReadonlySet<number>; owner?: boolean },
  launches: readonly ReadRecord[],
  nowMs: number,
  threads: (pr: number) => Promise<Outcome<number>>,
  skipped: string | null = null,
  bound?: TickBound,
  clone?: CloneReads,
): Promise<{
  serialized: Contention;
  prFiles?: FilesObservation;
  /** The catalog's text on the default branch, where this tick read it; `null` when the branch has none. */
  catalogText?: string | null;
  /** Why `catalogText` is absent. */
  catalogUnread?: string;
}> {
  // A later forge read (for example merged follow-ups) must not hide a
  // complete open listing: changed-file evidence remains useful and its own
  // failed record still prevents action for this tick.
  const forgeUnread =
    "the pull requests did not read this tick, so the change-area catalog was not read";
  if (!forge.openReadable)
    return { serialized: UNREAD_CONTENTION, catalogUnread: forgeUnread };
  const merged = new Set(forge.merged.map((m) => m.number));
  const drives = forge.drives.filter((d) => !merged.has(d.number));
  const prFiles = await observePrFiles(
    repo.slug,
    forge.open,
    nowMs,
    skipped,
    bound,
    undefined,
    undefined,
    clonedBranchHead(clone, repo.path),
    forge.filesHeld,
  );
  report.prFiles = summarizePrFiles(prFiles.evidence);
  // A file read can fail even when no serialized group consumes that PR.
  // Keep actual call failures on the ordinary repository failure path; budget
  // deferrals deliberately carry no failure class and remain quiet.
  for (const file of prFiles.evidence)
    if ("failure" in file)
      report.records.push({
        record: "forge",
        source: `gh ${repo.slug} PR #${file.pr} files`,
        ok: false,
        detail: `the changed files of PR #${file.pr} could not be read: ${file.reason}`,
        failure: file.failure,
      });
  // A complete open listing is enough to observe changed files, but it is
  // not enough to settle serialization after any later forge read failed.
  // In particular, retaining an empty drive set here would end live holds.
  if (!forge.ok)
    return {
      serialized: UNREAD_CONTENTION,
      prFiles,
      catalogUnread: forgeUnread,
    };
  const path = configuredCatalog(values);
  if (skipped !== null && path !== null)
    return {
      serialized: skippedContention(repo, report, drives, path, skipped, bound),
      prFiles,
      catalogUnread: `the change-area catalog was not read: ${skipped}`,
    };
  const where = `${repo.slug}@${repo.defaultBranch}:${path ?? ""}`;
  let catalogText: string | null | undefined;
  const repoLaunches = launches.filter((r) => r.record.repo === repo.slug);
  const expedited = new Set(
    repoLaunches
      .filter(({ record }) => record.expeditedPickup === true)
      .map((pickup) => pickupResultPr(pickup, repo)),
  );
  const contention = await readContention(
    {
      catalogPath: path,
      where,
      drives,
      created: forge.created,
      launches: repoLaunches,
      expedited: new Set(
        forge.open
          .filter((pr) => expedited.has(pr.number))
          .map((pr) => pr.number),
      ),
      failingChecks: new Set(
        forge.open
          .filter((pr) => pr.failingChecks === true)
          .map((pr) => pr.number),
      ),
      ...(forge.heldElsewhere === undefined
        ? {}
        : { heldElsewhere: forge.heldElsewhere }),
    },
    {
      catalog: async (p) => {
        const relative = repositoryPath(p);
        if (!relative.ok) return relative;
        const text = await heldRead(
          bound,
          "the change-area catalog was read",
          () => clonedFile(clone, repo, relative.value),
        );
        if (text.ok) catalogText = text.value;
        return text;
      },
      files: prFiles.files,
      threads,
    },
  );
  if (path !== null) report.records.push(catalogRecord(where, contention));
  if (contention.report !== null) report.serialized = contention.report;
  const observed = {
    serialized: contention,
    prFiles,
    ...(catalogText === undefined
      ? { catalogUnread: catalogUnread(path, contention) }
      : { catalogText }),
  };
  if (forge.owner === false) return observed;
  for (const reason of settleHolds(repo.slug, contention, isoFromMs(nowMs)))
    report.unplaced.push({
      target: "the outcome log",
      record: "runtime",
      reason,
    });
  return observed;
}
