/**
 * How each park left, for the outcome log: the tick's line keeps every park
 * on the ledgers it read, with its class, digest and the answers it read,
 * and the identities of the resolution receipts it has ingested
 * (`skills/drive-pr/scripts/lib/state/resolution-receipt.ts`). The next tick
 * that reads the whole machine file compares:
 *
 * | What the ledgers show | Event row |
 * | --- | --- |
 * | a receipt whose identity the line has not ingested, whether or not the line held its park | `park-answered`, `park-provisional`, or `park-resolved-thread` |
 * | a park the line held that is gone, with no receipt for it | `park-removed` |
 * | a park on a pull request no longer open | its final receipts count; without a receipt it leaves without a row |
 *
 * So a park raised and answered between two ticks is counted from its
 * receipt, and a park withdrawn or framed again is never counted as
 * answered. A park on a ledger this tick did not read stays held for a
 * later tick to judge. A row's key is the park occurrence, so no occurrence
 * is counted twice, and only the tick of the host that owns the repository
 * (`owner` in the machine file) writes rows. The line keeps an ingested
 * identity only while a ledger it read lists its receipt.
 */
import {
  answerView,
  answerWords,
  type ShownAnswer,
} from "../../shared/decision-card.ts";
import {
  parkOccurrence,
  type ResolutionReceipt,
} from "../../skills/drive-pr/scripts/lib/state/resolution-receipt.ts";
import {
  OLDER_PARKS_CUT,
  RESOLVED_PARKS_CUT,
  type Ledger,
} from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import type { LinePark } from "./dashboard-contract.ts";
import type { EventRow, ParkFacts } from "./log.ts";
import type { DrivenPr } from "./types.ts";
import { parseMs } from "../../shared/time.ts";

/** What a ledger that read holds of its parks: every park, and the receipts of those re-arms unparked. */
export interface LedgerParks {
  parked: Array<
    Pick<LinePark, "key" | "kind" | "digest" | "parkedAt"> & {
      class?: string;
    }
  >;
  resolved: ResolutionReceipt[];
  /** The ledger's size cut dropped receipts, so a park's absence from it says nothing of how it left. */
  receiptsCut?: boolean;
}

export function ledgerParks(
  ledger: Ledger,
  observed: readonly ResolutionReceipt[] = [],
): LedgerParks {
  return {
    parked: ledger.parked.map((p) => ({
      key: p.key,
      kind: p.kind,
      ...(p.digest === undefined ? {} : { digest: p.digest }),
      ...(p.at === undefined ? {} : { parkedAt: p.at }),
      ...(p.class === undefined ? {} : { class: p.class }),
    })),
    resolved: [...(ledger.resolvedParks ?? []), ...observed],
    ...(ledger.cut.some(
      (c) => c === RESOLVED_PARKS_CUT || c === OLDER_PARKS_CUT,
    )
      ? { receiptsCut: true }
      : {}),
  };
}

/** One repository as the tick read it. */
export interface ParkRepo {
  slug: string;
  owner: boolean;
  /** The open pull requests; `null` when the forge's listing did not read. */
  open: number[] | null;
  drives: DrivenPr[];
  /** Final ledgers read only for accounting, never drive planning. */
  finalParks?: FinalParks[];
}

export interface FinalParks {
  number: number;
  parks: LedgerParks;
  /** False when answer reads failed, so existing receipts count but held parks remain pending. */
  complete?: boolean;
}

/** What the line carries from the tick before. */
export interface ParkMemory {
  parks?: LinePark[];
  ingested?: string[];
}

/** How one park left the tick's ledgers, for the need that held it: who answered and what they chose, or that it was withdrawn. */
export interface ParkLeft {
  repo: string;
  /** `PR #7`. */
  target: string;
  /** The park's key: the decision a need on the target carried. */
  key: string;
  kind: LinePark["kind"];
  /** The framing the park carried; `null` when it had none. */
  digest: string | null;
  /** When it was parked; the occurrence's time. */
  parkedAt: string | null;
  outcome: ParkFacts["outcome"];
  /** When it left: the receipt's time, else the tick's. */
  at: string;
  /** The answers the receipt consumed, one a person; empty when none was. */
  answers: ShownAnswer[];
  /** The people whose answers the receipt consumed. */
  people: string[];
  /** The first answer's option, when it chose one. */
  option: string | null;
  recommended: boolean | null;
  /** Each answer in words (`answerWords`). */
  words: string[];
  /** The first answer's link. */
  url: string | null;
}

export interface ParkOutcomes {
  parks: LinePark[];
  ingested: string[];
  rows: EventRow[];
  /** How each park the rows account for left, in the rows' order. */
  left: ParkLeft[];
}

const identityOf = (p: LinePark): string | null =>
  p.parkedAt === undefined
    ? null
    : parkOccurrence(p.repo, p.pr, {
        key: p.key,
        ...(p.digest === undefined ? {} : { digest: p.digest }),
        parkedAt: p.parkedAt,
      });

function receiptIdentity(
  slug: string,
  pr: number,
  r: ResolutionReceipt,
): string {
  return parkOccurrence(slug, pr, {
    key: r.key,
    ...(r.digest === undefined ? {} : { digest: r.digest }),
    parkedAt: r.parkedAt,
  });
}

/** The parks a drive's ledger holds, with the answers the tick read for each. */
function parksOf(slug: string, d: DrivenPr): LinePark[] {
  return (d.parks?.parked ?? []).map((p) => {
    const read = d.waiting?.find((w) => w.key === p.key)?.answers ?? [];
    return {
      repo: slug,
      pr: d.number,
      key: p.key,
      kind: p.kind,
      ...(p.digest === undefined ? {} : { digest: p.digest }),
      ...(p.parkedAt === undefined ? {} : { parkedAt: p.parkedAt }),
      class: p.class ?? null,
      ...(read.length === 0 ? {} : { answers: read.map(answerView) }),
    };
  });
}

function spanMs(from: string, to: string | undefined): number | undefined {
  if (to === undefined) return undefined;
  const span = parseMs(to) - parseMs(from);
  return Number.isFinite(span) ? Math.max(0, span) : undefined;
}

/** What a receipt says of the choice: its form, whether it took the recommendation, whether a note narrowed it. */
function choiceFacts(
  r: ResolutionReceipt,
): Pick<ParkFacts, "form" | "recommended" | "note"> {
  if (r.outcome === "provisional" || r.answers.length === 0)
    return { form: null, recommended: null, note: false };
  const choice = r.answers[0]?.choice;
  if (choice === undefined)
    return { form: "free", recommended: null, note: false };
  return {
    form: choice.form,
    recommended: choice.recommended,
    note: r.answers.some((a) => a.choice?.note !== undefined),
  };
}

/**
 * The ledger publishes a park the forge resolved as an `answered` receipt with
 * no answers, which readers of earlier releases accept. A human answer always
 * leaves at least one, so that shape is the resolved-thread outcome.
 */
function receiptOutcome(r: ResolutionReceipt): ResolutionReceipt["outcome"] {
  return r.outcome === "answered" && r.answers.length === 0
    ? "resolved-thread"
    : r.outcome;
}

/** A receipt as readers of this release see it, the forge-resolved shape named. */
function readReceipt(published: ResolutionReceipt): ResolutionReceipt {
  return { ...published, outcome: receiptOutcome(published) };
}

function receiptRow(slug: string, pr: number, r: ResolutionReceipt): EventRow {
  const facts = choiceFacts(r);
  const waited = spanMs(r.parkedAt, r.answeredAt ?? r.resolvedAt);
  const said =
    r.outcome === "provisional"
      ? "handed on unanswered, to be decided provisionally"
      : r.outcome === "resolved-thread"
        ? "was already resolved on the forge, without a human answer"
        : `answered: ${r.answers.map((a) => answerWords(answerView(a))).join("; ")}`;
  return {
    kind: "event",
    key: `park ${receiptIdentity(slug, pr, r)}`,
    at: r.resolvedAt,
    repo: slug,
    stage: "rearm",
    target: `PR #${pr}`,
    event:
      r.outcome === "provisional"
        ? "park-provisional"
        : r.outcome === "resolved-thread"
          ? "park-resolved-thread"
          : "park-answered",
    account: null,
    class: null,
    reason: `${r.kind} ${r.key}${r.class === undefined ? "" : ` (class ${r.class})`} ${said}`,
    ...(waited === undefined ? {} : { durationMs: waited }),
    park: {
      key: r.key,
      class: r.class ?? null,
      digest: r.digest ?? null,
      parkedAt: r.parkedAt,
      outcome: r.outcome,
      ...facts,
    },
  };
}

/** How a park whose receipt this tick ingested left, for the need that held it. */
function receiptLeft(slug: string, pr: number, r: ResolutionReceipt): ParkLeft {
  const first = r.answers[0];
  const answers = r.answers.map(answerView);
  return {
    repo: slug,
    target: `PR #${pr}`,
    key: r.key,
    kind: r.kind,
    digest: r.digest ?? null,
    parkedAt: r.parkedAt ?? null,
    outcome: r.outcome,
    at: r.resolvedAt,
    answers,
    people: [...new Set(r.answers.map((a) => a.author))],
    option: first?.choice?.option ?? null,
    recommended: first?.choice?.recommended ?? null,
    words: answers.map(answerWords),
    url: first?.url ?? null,
  };
}

function removedRow(
  p: LinePark,
  identity: string,
  why: string,
  nowIso: string,
): EventRow {
  return {
    kind: "event",
    key: `park ${identity}`,
    at: nowIso,
    repo: p.repo,
    stage: "rearm",
    target: `PR #${p.pr}`,
    event: "park-removed",
    account: null,
    class: null,
    reason: `${p.kind} ${p.key}${p.class === null ? "" : ` (class ${p.class})`} left the ledger with no resolution receipt: ${why}`,
    park: {
      key: p.key,
      class: p.class,
      digest: p.digest ?? null,
      parkedAt: p.parkedAt ?? nowIso,
      outcome: "removed",
      form: null,
      recommended: null,
      note: false,
    },
  };
}

/** Every receipt the repository's ledgers list, by identity, with the pull request it is on. */
function receiptsOf(
  slug: string,
  read: ReadonlyMap<number, { number: number; parks?: LedgerParks }>,
): Map<string, { pr: number; receipt: ResolutionReceipt }> {
  const out = new Map<string, { pr: number; receipt: ResolutionReceipt }>();
  for (const d of read.values())
    for (const receipt of d.parks?.resolved ?? [])
      out.set(receiptIdentity(slug, d.number, receipt), {
        pr: d.number,
        receipt,
      });
  return out;
}

/** How a held park that this tick's ledgers no longer list is accounted for. */
type Gone =
  /** Its ledger was read, listed no receipt, and was not cut: it was withdrawn or framed again. */
  | "withdrawn"
  /** The tick cannot tell how it left: keep it as held. */
  | "unknown"
  /** Its final ledger was read: no receipt means no row claims how it left. */
  | "closed";

function goneHow(
  repo: ParkRepo,
  read: ReadonlyMap<number, DrivenPr>,
  pr: number,
): Gone {
  if (repo.open !== null && !repo.open.includes(pr))
    return repo.finalParks?.some(
      (p) => p.number === pr && p.complete !== false,
    ) || !repo.owner
      ? "closed"
      : "unknown";
  const d = read.get(pr);
  if (d !== undefined)
    // Receipts the size cut dropped may have been the answer to this park.
    return d.parks?.receiptsCut === true ? "unknown" : "withdrawn";
  return "unknown";
}

/** The remembered parks of one repository that no longer show: carried while unknown, removed once withdrawn. */
function carriedParks(
  repo: ParkRepo,
  read: ReadonlyMap<number, DrivenPr>,
  memory: ParkMemory,
  seen: ReadonlySet<string | null>,
  nowIso: string,
): Omit<ParkOutcomes, "ingested"> {
  const parks: LinePark[] = [];
  const rows: EventRow[] = [];
  const left: ParkLeft[] = [];
  for (const p of memory.parks ?? []) {
    const identity = p.repo === repo.slug ? identityOf(p) : null;
    if (identity === null || seen.has(identity)) continue;
    const how = goneHow(repo, read, p.pr);
    if (how === "unknown") parks.push(p);
    else if (how === "withdrawn" && repo.owner) {
      rows.push(
        removedRow(p, identity, "it was withdrawn or framed again", nowIso),
      );
      left.push({
        repo: p.repo,
        target: `PR #${p.pr}`,
        key: p.key,
        kind: p.kind,
        digest: p.digest ?? null,
        parkedAt: p.parkedAt ?? null,
        outcome: "removed",
        at: nowIso,
        answers: [],
        people: [],
        option: null,
        recommended: null,
        words: [],
        url: null,
      });
    }
  }
  return { parks, rows, left };
}

/** One repository's parks, ingested receipts and rows. */
function repoOutcomes(
  repo: ParkRepo,
  memory: ParkMemory,
  nowIso: string,
): ParkOutcomes {
  const read = new Map(
    repo.drives.flatMap((d) =>
      d.parks === undefined ? [] : [[d.number, d] as const],
    ),
  );
  const parks = [...read.values()].flatMap((d) => parksOf(repo.slug, d));
  const held = new Set(parks.map(identityOf));
  const receipts = receiptsOf(
    repo.slug,
    new Map<number, { number: number; parks?: LedgerParks }>([
      ...read,
      ...(repo.finalParks ?? []).map((p) => [p.number, p] as const),
    ]),
  );
  const before = new Set(memory.ingested ?? []);
  const ingested = repo.owner ? [...receipts.keys()] : [];
  const fresh = ingested
    .filter((identity) => !before.has(identity))
    .flatMap((identity) => {
      const found = receipts.get(identity);
      return found === undefined ? [] : [found];
    });
  const normalized = fresh.map((f) => ({
    pr: f.pr,
    receipt: readReceipt(f.receipt),
  }));
  const rows = normalized.map((f) => receiptRow(repo.slug, f.pr, f.receipt));
  const left = normalized.map((f) => receiptLeft(repo.slug, f.pr, f.receipt));
  const gone = carriedParks(
    repo,
    read,
    memory,
    new Set([...held, ...receipts.keys()]),
    nowIso,
  );
  parks.push(...gone.parks);
  rows.push(...gone.rows);
  left.push(...gone.left);
  return { parks, ingested, rows, left };
}

/**
 * Every repository's parks and ingested receipts for the line, and the
 * event rows of the parks that left since the line before.
 */
export function parkOutcomes(
  repos: readonly ParkRepo[],
  memory: ParkMemory,
  nowIso: string,
): ParkOutcomes {
  const each = repos.map((r) => repoOutcomes(r, memory, nowIso));
  return {
    parks: each.flatMap((o) => o.parks),
    ingested: each.flatMap((o) => o.ingested),
    rows: each.flatMap((o) => o.rows),
    left: each.flatMap((o) => o.left),
  };
}

/**
 * The park outcomes with what the line before held for the listed
 * repositories this tick's part of the line does not carry: those it did not
 * read (a wake-up for a few, a busy repository), could not identify, or read
 * after a newer tick had (`accepted` names the slugs whose part this tick
 * wrote). Their parks and ingested receipts carry forward as unread, so
 * neither a gap nor an older read ever counts as parks leaving.
 */
export function withUnreadRepos(
  parked: ParkOutcomes,
  accepted: ReadonlySet<string>,
  listed: ReadonlySet<string>,
  before: ParkMemory,
): ParkOutcomes {
  const held = new Set(parked.parks.map((p) => `${p.repo}#${p.pr} ${p.key}`));
  const kept = (before.parks ?? []).filter(
    (p) =>
      listed.has(p.repo) &&
      !accepted.has(p.repo) &&
      !held.has(`${p.repo}#${p.pr} ${p.key}`),
  );
  const seen = new Set(parked.ingested);
  const ingested = (before.ingested ?? []).filter((i) => {
    const repo = i.split("#")[0] ?? "";
    return !seen.has(i) && listed.has(repo) && !accepted.has(repo);
  });
  return {
    ...parked,
    parks: [...parked.parks, ...kept],
    ingested: [...parked.ingested, ...ingested],
  };
}
