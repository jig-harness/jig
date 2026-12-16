/**
 * A waiting status evaluation read from the hub's copy of its pull request
 * ([design/control-plane.md § The change feed](../../../../../../design/control-plane.md#the-change-feed)).
 *
 * On a host enrolled in a hub, a polling `drive-status.ts` asks the hub once
 * per evaluation for its pull request (`plugin/hub/host/pass-read.ts`, under
 * the host's watch credential), confirmed within `PASS_BOUND_MS`. The
 * evaluation's observations (`observed` reads) of five families are then
 * taken from that copy where it holds the family whole and current:
 *
 * | Family | From the copy | Not held, read on the forge, when |
 * | --- | --- | --- |
 * | `pull` | the header: state, draft, head and base with their branches, mergeability and merge state | its mergeability is null (GitHub is computing it) or was read for another head or base, or a field is missing |
 * | `checks` | the head's check runs, the latest of each name in each suite, as the listing's default filter gives them | asked for another commit, a run lacks a field the copy keeps since this release, or two runs of one name have no suite |
 * | `statuses` | the head's commit statuses | asked for another commit, a status lacks its description or link, names no commit, or two contexts differ only in case |
 * | `reviews` | every submitted review with its author, commit, time and text | a review lacks a field the copy keeps since this release, or its state, commit, submission time or text is not a string |
 * | `comments` | every conversation comment with its author and text | the copy holds none of them (`commentsHeld` not true) or one without its link |
 *
 * The copy is used only when its header is held: every other family is
 * judged at the head the header names. A copy the hub held at its limits
 * (`pullReadIncomplete`), one older than the bound, an absent one, a hub
 * that does not answer and a refusal all send the whole evaluation to the
 * forge, the waiting cache's path included (`evaluate.ts`).
 *
 * A served evaluation answers only a wait for the reviewer that the change
 * feed can end (`HubWait.holds`): a wait for GitHub to show a push
 * (`HEAD_LAG`) is GitHub's own to answer. It reads nothing that only a
 * verdict needs: where the
 * evaluation would enumerate the work (the review threads and summary
 * findings) or re-read the pull request before a terminal claim
 * (`stillOnHead`, the closure re-check), it stops (`servedStop`), and the
 * whole evaluation is gathered again from the forge, so every verdict that
 * ends the wait rests on the forge alone. A read that guards a write
 * (`guarding` or `fresh`, `mark-ready.ts`, `guarded-push.ts`, a ledger's
 * author checks) never consults the copy, and a comment or review taken
 * from it is trusted by its author's login exactly as one listed on the
 * forge: the copy's author association is never read.
 *
 * Each evaluation is counted in the outbound ledger under the hub's
 * credential: `drive-status hub evaluation served`, `drive-status hub
 * evaluation ends-wait` (a served one whose verdict was gathered again from
 * the forge), or `drive-status hub evaluation direct (<why>)`; a served one
 * and an ends-wait one also count each family the served attempt read as
 * `drive-status hub read served <family>` or
 * `drive-status hub read direct <family> (<why>)` (`jig budget` lists them).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CommitStatus } from "../../../../../shared/ci-status.ts";
import type { Clock } from "../../../../../shared/clock.ts";
import type { Outcome } from "../../../../../shared/outcome.ts";
import { credentialKey } from "../../../../../shared/outbound/budget.ts";
import { outboundOf } from "../../../../../shared/outbound/failure.ts";
import { recordCall } from "../../../../../shared/outbound/ledger.ts";
import { CHECK_SUMMARY_LIMIT } from "../../../../../shared/reviewer-profiles.ts";
import {
  heldComments,
  heldFact,
  heldFamily,
  type HubHeld,
} from "../../../../../hub/host/held.ts";
import {
  type PassReadCode,
  readPassPull,
} from "../../../../../hub/host/pass-read.ts";
import type { HubWatch } from "../../../../../hub/host/watch.ts";
import { ACTIVE_INTERVAL_MS } from "../../../../../hub/core/world-refresh.ts";
import type { CheckRun } from "./commit-observations.ts";
import type { PrSnapshot, PrSnapshotRead } from "./pr-snapshot.ts";

/**
 * The oldest confirmation a pass takes: the hub re-validates an open pull
 * request with a drive every `ACTIVE_INTERVAL_MS`
 * (`plugin/hub/core/world-refresh.ts`), and its events move the copy in
 * between, so a copy inside this bound is as current as the hub's active
 * class promises.
 */
export const PASS_BOUND_MS = ACTIVE_INTERVAL_MS;

/** How long a refused or unanswered read keeps the probe from asking the hub again. */
export const READ_REST_MS = 60_000;

/** The deadline of one read: the hub answers from its copy, or reads through within a second. */
export const READ_MS = 2_000;

/** The families an evaluation can take from the copy. */
export type HubFamily = "pull" | "checks" | "statuses" | "reviews" | "comments";

/** Why a family the copy holds in part, or for another target, is read on the forge. */
type FamilyWhy =
  | "other-target"
  | "fields-missing"
  | "not-whole"
  | "comments-not-held"
  | "malformed";

/** Why a whole evaluation reads the forge. */
type EvaluationWhy = PassReadCode | "resting" | "budget" | "header";

const SHA = /^[0-9a-f]{40,64}$/;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether `value` holds every one of `fields`, null or not. */
const holds = (value: Record<string, unknown>, fields: readonly string[]) =>
  fields.every((field) => field in value);

/** What the copy says of one family: the value, or why it is not held. */
type Held<T> = { ok: true; value: T } | { ok: false; why: FamilyWhy };
const notHeld = (why: FamilyWhy): Held<never> => ({ ok: false, why });

const MERGEABILITY = new Map<unknown, string>([
  [true, "MERGEABLE"],
  [false, "CONFLICTING"],
]);

const isText = (value: unknown): value is string => typeof value === "string";
const isFlag = (value: unknown): value is boolean => typeof value === "boolean";

/**
 * The header's facts the snapshot compares, each with what it must be. A
 * null mergeability is GitHub still computing it, which only the forge's
 * next answer settles, so it is not held: it is read there.
 */
const HEADER = {
  state: (value: unknown) => value === "open" || value === "closed",
  merged: isFlag,
  draft: isFlag,
  head: (value: unknown) => isText(value) && SHA.test(value),
  headRef: isText,
  baseHead: isText,
  baseRef: isText,
  mergeable: isFlag,
  mergeStateStatus: (value: unknown) => value === null || isText(value),
} as const;

/** The header as the pull document's snapshot reads it; not held unless every field the snapshot compares is there, its mergeability read at the head and base it holds. */
function header(held: HubHeld): Held<PrSnapshot> {
  const fact = (name: string) => heldFact(held, name);
  const whole = Object.entries(HEADER).every(([name, reads]) =>
    reads(fact(name)),
  );
  const head = String(fact("head"));
  const base = String(fact("baseHead"));
  if (
    !whole ||
    fact("mergeableHead") !== head ||
    fact("mergeableBase") !== base
  )
    return notHeld("not-whole");
  const open = fact("state") === "open";
  return {
    ok: true,
    value: {
      state: fact("merged") === true ? "MERGED" : open ? "OPEN" : "CLOSED",
      isDraft: fact("draft"),
      headRefOid: head,
      headRefName: String(fact("headRef")),
      baseRefOid: base,
      baseRefName: String(fact("baseRef")),
      mergeable: MERGEABILITY.get(fact("mergeable")) ?? "",
      mergeStateStatus: (text(fact("mergeStateStatus")) ?? "").toUpperCase(),
    },
  };
}

const CHECK_FIELDS = [
  "name",
  "status",
  "conclusion",
  "url",
  "suite",
  "app",
  "title",
  "summary",
  "summaryGaveUp",
  "startedAt",
  "completedAt",
] as const;

/** One held check run (`check:<id>`) as the listing reads it; why not, when it does not read. */
function checkRunOf(
  id: string,
  check: Record<string, unknown>,
): CheckRun | FamilyWhy {
  if (!holds(check, CHECK_FIELDS)) return "fields-missing";
  const number = Number(id);
  const suite = check.suite === null ? null : Number(check.suite);
  if (
    !Number.isSafeInteger(number) ||
    !isText(check.name) ||
    !isText(check.status) ||
    (suite !== null && !Number.isSafeInteger(suite)) ||
    (check.summary !== null && !isText(check.summary)) ||
    !isFlag(check.summaryGaveUp)
  )
    return "malformed";
  return {
    name: check.name,
    status: check.status,
    conclusion: text(check.conclusion),
    app: text(check.app) ?? "",
    title: text(check.title) ?? "",
    ...(isText(check.summary) && check.summary.trim() !== ""
      ? { summary: check.summary.slice(0, CHECK_SUMMARY_LIMIT) }
      : {}),
    ...(check.summaryGaveUp ? { summaryGaveUp: true as const } : {}),
    id: number,
    started: text(check.startedAt),
    completed: text(check.completedAt),
    suiteId: suite,
  };
}

/**
 * The check runs on `head`, the latest of each name in each suite (the
 * highest id, as GitHub numbers a re-run), which is what the forge's
 * listing gives by default; not held when one lacks a field this release
 * keeps, or two of one name have no suite to tell a re-run from another
 * check.
 */
function checkRuns(held: HubHeld, head: string): Held<CheckRun[]> {
  const checks = heldFamily(held, "check:");
  if (checks === null) return notHeld("malformed");
  const latest = new Map<string, CheckRun>();
  for (const [id, check] of checks) {
    if (check.head !== head) continue;
    const run = checkRunOf(id, check);
    if (typeof run === "string") return notHeld(run);
    const key = JSON.stringify([run.suiteId, run.name]);
    const known = latest.get(key);
    if (run.suiteId === null && known !== undefined)
      return notHeld("not-whole");
    if (known === undefined || known.id < run.id) latest.set(key, run);
  }
  return { ok: true, value: [...latest.values()].sort((a, b) => a.id - b.id) };
}

/**
 * The commit statuses on `head`, the newest of each context, as the
 * combined status gives them; not held when one lacks its description or
 * link, names no commit, or two contexts on the head differ only in case.
 */
function statuses(held: HubHeld, head: string): Held<CommitStatus[]> {
  const listed = heldFamily(held, "status:");
  if (listed === null) return notHeld("malformed");
  const out: CommitStatus[] = [];
  for (const [context, status] of listed) {
    if (typeof status.head !== "string") return notHeld("not-whole");
    if (status.head !== head) continue;
    if (!holds(status, ["state", "url", "description"]))
      return notHeld("fields-missing");
    const state = text(status.state);
    if (state === null) return notHeld("malformed");
    if (out.some((one) => sameName(one.context, context)))
      return notHeld("not-whole");
    out.push({
      context,
      state,
      description: text(status.description),
      targetUrl: text(status.url),
    });
  }
  return { ok: true, value: out };
}

/** Every review in the reviews listing's shape, oldest first; not held when one lacks a field this release keeps, or one whose state, commit, submission time or text is not a string. */
function reviews(held: HubHeld): Held<Record<string, unknown>[]> {
  const listed = heldFamily(held, "review:");
  if (listed === null) return notHeld("malformed");
  const out: Record<string, unknown>[] = [];
  for (const [id, review] of listed) {
    if (!holds(review, ["state", "author", "commit", "submittedAt", "body"]))
      return notHeld("fields-missing");
    const number = Number(id);
    const state = text(review.state);
    if (
      !Number.isSafeInteger(number) ||
      state === null ||
      state === "" ||
      !isText(review.commit) ||
      !isText(review.submittedAt) ||
      !isText(review.body)
    )
      return notHeld("malformed");
    out.push({
      id: number,
      // A review whose author is gone is no one's, as the forge lists it.
      user: { login: text(review.author) ?? "ghost" },
      state: state.toUpperCase(),
      commit_id: review.commit,
      submitted_at: review.submittedAt,
      body: review.body,
    });
  }
  return {
    ok: true,
    value: out.sort((a, b) => (a.id as number) - (b.id as number)),
  };
}

/**
 * One evaluation's copy of its pull request, and what each reader took from
 * it or read on the forge. Every accessor answers null for a family it does
 * not serve, and the caller then reads the forge as it would without a hub.
 */
export class HubCopy {
  readonly snapshot: PrSnapshot | null;
  private readonly outcomes = new Map<HubFamily, "served" | FamilyWhy>();
  private readonly repository: string;
  private readonly pull: string;
  private readonly held: HubHeld;

  constructor(repository: string, pull: string, held: HubHeld) {
    this.repository = repository;
    this.pull = pull;
    this.held = held;
    const read = header(held);
    this.snapshot = read.ok ? read.value : null;
    this.outcomes.set("pull", read.ok ? "served" : read.why);
  }

  /** The opening snapshot, as `readPrSnapshot` answers it; null when the header is not held. */
  pullSnapshot(): PrSnapshotRead | null {
    return this.snapshot === null
      ? null
      : { ok: true, snapshot: this.snapshot };
  }

  /** The check runs on `sha`, as the evaluation's listing reads them. */
  checkRuns(owner: string, repo: string, sha: string): CheckRun[] | null {
    return this.serve("checks", owner, repo, sha, (head) =>
      checkRuns(this.held, head),
    );
  }

  /** The commit statuses on `sha`, as the combined status reads them. */
  statuses(owner: string, repo: string, sha: string): CommitStatus[] | null {
    return this.serve("statuses", owner, repo, sha, (head) =>
      statuses(this.held, head),
    );
  }

  /** Every review of pull request `pr`, in the reviews listing's shape. */
  reviews(owner: string, repo: string, pr: string): unknown[] | null {
    return this.serve("reviews", owner, repo, pr, () => reviews(this.held));
  }

  /** Every conversation comment of pull request `pr`, in the comment listing's shape. */
  comments(owner: string, repo: string, pr: string): unknown[] | null {
    return this.serve("comments", owner, repo, pr, () => {
      const listed = heldComments(this.held);
      if (listed !== null) return { ok: true, value: listed };
      return notHeld(
        heldFact(this.held, "commentsHeld") === true
          ? "malformed"
          : "comments-not-held",
      );
    });
  }

  /** What each family read in this evaluation came to: served, or why not. */
  families(): ReadonlyMap<HubFamily, "served" | FamilyWhy> {
    return this.outcomes;
  }

  /**
   * Serve `family` for `owner/repo` and `key` (the head for a commit's
   * families, the pull request's number for the others) when the copy is
   * that target's and holds it; record what happened either way.
   */
  private serve<T>(
    family: HubFamily,
    owner: string,
    repo: string,
    key: string,
    read: (head: string) => Held<T>,
  ): T | null {
    const head = this.snapshot?.headRefOid ?? "";
    const commit = family === "checks" || family === "statuses";
    const ours =
      sameName(`${owner}/${repo}`, this.repository) &&
      (commit ? key === head : key === this.pull);
    const answer = ours ? read(head) : notHeld("other-target");
    this.outcomes.set(family, answer.ok ? "served" : answer.why);
    return answer.ok ? answer.value : null;
  }
}

const scope = new AsyncLocalStorage<HubCopy>();

/** The copy the running evaluation reads from; undefined outside a served evaluation. */
export function hubCopy(): HubCopy | undefined {
  return scope.getStore();
}

/** Why a served evaluation stops: what follows would end the wait, and is gathered from the forge. */
export const SERVED_STOP =
  "a served evaluation answers only a wait; this one is gathered again from the forge";

/** Whether the running evaluation is served from the hub's copy, which stops where a verdict that ends the wait is next. */
export function servedStop(): boolean {
  return scope.getStore() !== undefined;
}

export interface HubReadsDependencies extends Pick<Clock, "now"> {
  /** One `read` of the pull request, confirmed no earlier than `notOlderThan`, within `timeoutMs`. */
  read(
    notOlderThan: number,
    timeoutMs: number,
  ): Promise<Outcome<HubHeld, PassReadCode>>;
  /** Whether a state is a wait the change feed can end (`HubWait.holds`). */
  holds(state: string): boolean;
  /** Add `count` to the ledger row `operation`, in `unit`. */
  record(operation: string, unit: "evaluations" | "reads", count: number): void;
  /** A line for the probe's log. */
  note(line: string): void;
}

/** A drive-status run's evaluations through the hub's copy of its pull request. */
export class HubReads {
  private restUntil = Number.NEGATIVE_INFINITY;
  private lastWhy = "";
  private readonly repository: string;
  private readonly pull: string;
  private readonly deps: HubReadsDependencies;

  constructor(repository: string, pull: string, deps: HubReadsDependencies) {
    this.repository = repository;
    this.pull = pull;
    this.deps = deps;
  }

  /**
   * One evaluation through the copy: the served wait's exit code, the exit
   * code of the same evaluation gathered again from the forge when the copy
   * led to a verdict that ends the wait, or null when the copy was not used
   * (the caller then evaluates as without a hub). `leftSec`, the whole
   * seconds the caller has left of its `--timeout` (undefined for its
   * first evaluation), bounds the read, and a spent one sends the
   * evaluation to the forge, which says the budget is spent.
   */
  async evaluate(
    report: { state: string },
    evaluateFresh: () => Promise<number>,
    leftSec?: number,
  ): Promise<number | null> {
    if (this.deps.now() < this.restUntil) return this.direct("resting");
    const timeoutMs = Math.min(READ_MS, (leftSec ?? Infinity) * 1000);
    if (timeoutMs <= 0) return this.direct("budget");
    const held = await this.deps.read(
      this.deps.now() - PASS_BOUND_MS,
      timeoutMs,
    );
    if (!held.ok) {
      const { code, reason } = held.failure;
      if (code === "unanswered" || code === "refused") {
        const until = outboundOf(held.failure)?.until ?? 0;
        this.restUntil = Math.max(this.deps.now() + READ_REST_MS, until);
      }
      return this.direct(code, reason);
    }
    const copy = new HubCopy(this.repository, this.pull, held.value);
    if (copy.snapshot === null)
      return this.direct(
        "header",
        `the hub's copy does not hold the pull request's header whole (${copy.families().get("pull")})`,
      );
    const code = await scope.run(copy, evaluateFresh);
    // A wait for GitHub to show a push is GitHub's own to answer: only it
    // says whether the push landed, so the copy never holds a pass there.
    if (
      code === 4 &&
      report.state !== "HEAD_LAG" &&
      this.deps.holds(report.state)
    ) {
      this.served(copy);
      return code;
    }
    this.endsWait(copy);
    return evaluateFresh();
  }

  /** Count an evaluation the copy did not serve; say why when it differs from the last. */
  private direct(why: EvaluationWhy, reason?: string): null {
    this.deps.record(
      `drive-status hub evaluation direct (${why})`,
      "evaluations",
      1,
    );
    if (reason !== undefined && why !== this.lastWhy)
      this.deps.note(`reading #${this.pull} on the forge: ${reason}`);
    this.lastWhy = why;
    return null;
  }

  /** Count a served evaluation and each family it read. */
  private served(copy: HubCopy): void {
    this.deps.record("drive-status hub evaluation served", "evaluations", 1);
    this.countFamilies(copy);
    this.lastWhy = "served";
  }

  /**
   * Count an evaluation the copy served whose published verdict was
   * gathered again from the forge: the hub read and the families the served
   * attempt took from the copy are real, so they are counted as served
   * reads, while the evaluation gets its own row apart from both `served`
   * and `direct` — the hub answered, and the verdict still came from the
   * forge.
   */
  private endsWait(copy: HubCopy): void {
    this.deps.record("drive-status hub evaluation ends-wait", "evaluations", 1);
    this.countFamilies(copy);
    this.lastWhy = "ends-wait";
  }

  /** Count each family a served attempt read: from the copy, or why not. */
  private countFamilies(copy: HubCopy): void {
    for (const [family, read] of copy.families())
      this.deps.record(
        read === "served"
          ? `drive-status hub read served ${family}`
          : `drive-status hub read direct ${family} (${read})`,
        "reads",
        1,
      );
  }
}

/**
 * A run's evaluations through the hub's copy of `owner/repo#pr`, under the
 * host's `watch` credential: one request to the hub per evaluation, each
 * counted in the ledger under the hub's own credential key, beside the
 * transport's row for the call itself.
 */
export function hubReadsFor(
  watch: HubWatch,
  pull: { owner: string; repo: string; pr: string },
  deps: Pick<HubReadsDependencies, "now" | "holds" | "note">,
): HubReads {
  const repository = `${pull.owner}/${pull.repo}`;
  const { url } = watch.target;
  const credential = credentialKey(
    "hub",
    URL.canParse(url) ? new URL(url).origin : url,
  );
  return new HubReads(repository, pull.pr, {
    ...deps,
    read: (notOlderThan, timeoutMs) =>
      readPassPull(
        watch,
        { repository, pull: Number(pull.pr) },
        { notOlderThan, timeoutMs },
      ),
    record(operation, unit, count) {
      recordCall({
        system: "hub",
        credential,
        operation,
        unit,
        requests: 0,
        cost: count,
        durationMs: 0,
      });
    },
  });
}
