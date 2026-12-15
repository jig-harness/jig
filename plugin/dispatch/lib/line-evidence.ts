/**
 * The evidence the tick adds to the line it built, before that line is
 * merged with the one before (`line-evidence-contract.ts`): each piece of
 * work's record, what ranks each Ready card, and each question's durable
 * record. It is computed from what the observe phase already holds and from
 * the line before; a repository whose reads did not finish gets none, and
 * keeps the part the line before held.
 */
import type { LineReady, LineSnapshot } from "./dashboard-contract.ts";
import type { LinePriority, LineWork } from "./line-evidence-contract.ts";
import type { RepoLineInput } from "./line.ts";
import { lineWork } from "./line-work.ts";
import { questionRecords } from "./question-record.ts";
import { mergeEvidence } from "./ready-evidence.ts";
import type { RepoReport } from "./types.ts";

/** What the tick holds beside the line. */
interface TickEvidence {
  reports: readonly RepoReport[];
  inputs: ReadonlyMap<string, RepoLineInput>;
  at: string;
}

/** Adds each Ready card's evidence, ranked by the priority of the work it finishes. */
function addMergeEvidence(
  ready: readonly LineReady[],
  report: RepoReport,
  input: RepoLineInput & { evidence: NonNullable<RepoLineInput["evidence"]> },
  work: readonly LineWork[],
  before: LineSnapshot | null,
  at: string,
): void {
  const cards = report.board?.cards ?? [];
  const priorities = new Map(
    work.flatMap(
      (w): Array<[number, LinePriority | null]> =>
        w.pr === null ? [] : [[w.pr, w.priority]],
    ),
  );
  const facts = {
    cards,
    catalog: input.evidence.catalog,
    catalogMissing: input.evidence.catalogMissing,
    holds: input.evidence.holds,
    priorityOf: (pr: number) => priorities.get(pr) ?? null,
    before: (pr: number) =>
      before?.ready?.find((r) => r.repo === report.slug && r.pr === pr),
    at,
  };
  for (const entry of ready) {
    const card = cards.find((c) => c.number === entry.pr);
    if (entry.repo === report.slug && card !== undefined)
      entry.evidence = mergeEvidence(card, facts);
  }
}

/** `fresh` with its work, its Ready cards' evidence and its questions' records. */
export function withEvidence(
  fresh: LineSnapshot,
  before: LineSnapshot | null,
  tick: TickEvidence,
): LineSnapshot {
  const work: LineWork[] = [];
  const omitted = new Map<string, number>();
  for (const report of tick.reports) {
    const input = tick.inputs.get(report.path);
    const { slug } = report;
    if (slug === null || input?.evidence === undefined) continue;
    const { evidence } = input;
    const here = lineWork({
      slug,
      line: fresh,
      drives: input.drives,
      links: input.links ?? null,
      evidence,
      before: (before?.work ?? []).filter((w) => w.repo === slug),
      at: tick.at,
      boundMs: fresh.intervalMs + fresh.longestTickMs,
    });
    work.push(...here.work);
    if (here.omitted > 0) omitted.set(slug, here.omitted);
    addMergeEvidence(
      fresh.ready ?? [],
      report,
      { ...input, evidence },
      here.work,
      before,
      tick.at,
    );
  }
  return {
    ...fresh,
    needs: questionRecords(fresh.needs, before?.needs ?? []),
    work,
    repos: fresh.repos.map((repo) => {
      const left = repo.slug === null ? undefined : omitted.get(repo.slug);
      return left === undefined ? repo : { ...repo, workOmitted: left };
    }),
  };
}
