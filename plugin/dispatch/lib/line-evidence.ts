/**
 * The evidence the tick adds to the line it built, before that line is
 * merged with the one before (`line-evidence-contract.ts`): each piece of
 * work's record, what ranks each Ready card, and each question's durable
 * record. It is computed from what the observe phase already holds and from
 * the line before; a repository whose reads did not finish gets none, and
 * keeps the part the line before held. The evidence is an addition, so a
 * defect in computing it never keeps the line from being written: the line
 * then carries what the one before held of it.
 */
import { failureText } from "../../shared/failure-text.ts";
import { defectOf, logDefect } from "./defect.ts";
import { attempt } from "../../shared/outcome.ts";
import { continues } from "./need-identity.ts";
import type {
  LineNeed,
  LineReady,
  LineSnapshot,
} from "./dashboard-contract.ts";
import type { LinePriority, LineWork } from "./line-evidence-contract.ts";
import type { RepoLineInput } from "./line.ts";
import { lineWork } from "./line-work.ts";
import { questionRecords } from "./question-record.ts";
import { mergeEvidence } from "./ready-evidence.ts";
import type { Defect, RepoReport } from "./types.ts";

/** What the tick holds beside the line. */
interface TickEvidence {
  reports: readonly RepoReport[];
  inputs: ReadonlyMap<string, RepoLineInput>;
  at: string;
}

/** Each Ready card with its own evidence, computed without changing the cards handed in. */
function withMergeEvidence(
  ready: readonly LineReady[],
  report: RepoReport,
  input: RepoLineInput & { evidence: NonNullable<RepoLineInput["evidence"]> },
  work: readonly LineWork[],
  before: LineSnapshot | null,
  at: string,
): LineReady[] {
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
    holdsMissing: input.evidence.holdsMissing,
    priorityOf: (pr: number) => priorities.get(pr) ?? null,
    before: (pr: number) =>
      before?.ready?.find((r) => r.repo === report.slug && r.pr === pr),
    at,
    unplaced: (report.board?.unread ?? []).map((entry) => entry.number),
  };
  return ready.map((entry) => {
    const card = cards.find((c) => c.number === entry.pr);
    return entry.repo === report.slug && card !== undefined
      ? { ...entry, evidence: mergeEvidence(card, facts) }
      : entry;
  });
}

/** The work the line before held of one repository, each piece as of the tick that observed it. */
const keptWork = (before: LineSnapshot | null, slug: string): LineWork[] =>
  (before?.work ?? []).filter((w) => w.repo === slug);

const NOT_COMPUTED =
  "as an earlier tick computed it: this tick did not, and its receipt says why";

/** The evidence the line before held of a Ready card at the same head, with a gap that says it is an earlier tick's. */
function keptCard(card: LineReady, before: LineSnapshot | null): LineReady {
  const evidence = before?.ready?.find(
    (r) => r.repo === card.repo && r.pr === card.pr && r.head === card.head,
  )?.evidence;
  if (evidence === undefined) return card;
  const gaps = evidence.gaps.filter((gap) => gap.reason !== NOT_COMPUTED);
  return {
    ...card,
    evidence: {
      ...evidence,
      gaps: [...gaps, { field: "evidence", reason: NOT_COMPUTED }],
    },
  };
}

/** `need` with the records the line before held of the questions it still asks in the same words. */
function keptQuestions(need: LineNeed, before: LineSnapshot | null): LineNeed {
  const known = (before?.needs ?? [])
    .filter((n) => continues(n, need))
    .flatMap((n) => n.decisions);
  return {
    ...need,
    decisions: need.decisions.map((decision) => {
      const questionRecord = known.find(
        (d) =>
          d.key === decision.key &&
          d.kind === decision.kind &&
          d.digest === decision.digest &&
          d.parkedAt === decision.parkedAt,
      )?.questionRecord;
      return questionRecord === undefined
        ? decision
        : { ...decision, questionRecord };
    }),
  };
}

/** `built` with the evidence the line before held of what is still on it. */
function withKeptEvidence(
  built: LineSnapshot,
  before: LineSnapshot | null,
): LineSnapshot {
  return {
    ...built,
    needs: built.needs.map((need) => keptQuestions(need, before)),
    ...(built.ready === undefined
      ? {}
      : { ready: built.ready.map((card) => keptCard(card, before)) }),
    work: before?.work ?? [],
    repos: built.repos.map((repo) => {
      const held =
        repo.slug === null
          ? undefined
          : before?.repos.find((r) => r.slug === repo.slug)?.workOmitted;
      return held === undefined ? repo : { ...repo, workOmitted: held };
    }),
  };
}

/** `built` with its evidence, or, where computing it met a defect, with what the line before held of it and that defect for the receipt. */
export function lineEvidence(
  built: LineSnapshot,
  before: LineSnapshot | null,
  tick: TickEvidence,
): { line: LineSnapshot; defect?: Defect } {
  const made = attempt("defect", "the line's evidence", () =>
    withEvidence(built, before, tick),
  );
  if (made.ok) return { line: made.value };
  const { cause } = made.failure;
  const defect: Defect = {
    ...defectOf("close", cause),
    reason: `the line's evidence was not computed, so the line keeps what the tick before held of it: ${failureText(cause)}`,
  };
  logDefect("the line's evidence", defect, cause);
  return { line: withKeptEvidence(built, before), defect };
}

/** `fresh` with its work, its Ready cards' evidence and its questions' records. */
export function withEvidence(
  fresh: LineSnapshot,
  before: LineSnapshot | null,
  tick: TickEvidence,
): LineSnapshot {
  const work: LineWork[] = [];
  const omitted = new Map<string, number>();
  let ready = fresh.ready;
  for (const report of tick.reports) {
    const input = tick.inputs.get(report.path);
    const { slug } = report;
    if (slug === null) continue;
    if (input?.evidence === undefined) {
      work.push(...keptWork(before, slug));
      continue;
    }
    const { evidence } = input;
    const here = lineWork({
      slug,
      line: fresh,
      drives: input.drives,
      links: input.links ?? null,
      evidence,
      before: keptWork(before, slug),
      at: tick.at,
      boundMs: fresh.intervalMs + fresh.longestTickMs,
    });
    work.push(...here.work);
    if (here.omitted > 0) omitted.set(slug, here.omitted);
    if (ready !== undefined)
      ready = withMergeEvidence(
        ready,
        report,
        { ...input, evidence },
        here.work,
        before,
        tick.at,
      );
  }
  return {
    ...fresh,
    ...(ready === undefined ? {} : { ready }),
    needs: questionRecords(fresh.needs, before?.needs ?? []),
    work,
    repos: fresh.repos.map((repo) => {
      const left = repo.slug === null ? undefined : omitted.get(repo.slug);
      return left === undefined ? repo : { ...repo, workOmitted: left };
    }),
  };
}
