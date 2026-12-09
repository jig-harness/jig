/**
 * The hub's copy of a pull request in the shapes the tick's forge readers
 * take apart: an open one as the repository's query lists it
 * (`forge-batch.ts`, `listedPullRequest`), a merged one as the merged
 * listing gives it (`heldMerge`), and its conversation's comments as the
 * comment listing gives them (`restComment`). The hub keeps
 * GitHub's REST facts (`plugin/hub/core/world-facts.ts`); each is turned
 * into the field the query reads:
 *
 * | Query field | From the copy |
 * | --- | --- |
 * | `mergeable` | `true` `MERGEABLE`, `false` `CONFLICTING`, `null` (GitHub is computing it) `UNKNOWN` |
 * | `author` | its login, a bot's `name[bot]` as `app/name` |
 * | `assignees` | its assignee logins |
 * | `isCrossRepository` | whether the head's repository is another one, or gone |
 * | `statusCheckRollup` | the head commit's latest check run of each name in each suite, and its statuses |
 * | `unresolvedThreads` | the unresolved threads of the thread inventory |
 * | `closing`, `closingComplete` | the issues it closes, as its details read found them |
 *
 * Nothing is served that the copy does not hold whole and current. A pull
 * request is not held (`not-held`) when a fact is missing or was written
 * before the copy kept the field the query reads (a check's link on its head;
 * a check or status on an earlier head is not read), when two
 * checks of one name on its head have no suite, when it holds no thread
 * inventory, when it is closed or merged in the copy although the
 * repository lists it as open, or when its mergeability was read for another
 * head than the one it holds. It is `malformed` when a fact it holds does
 * not read. The caller then reads the forge itself. A copy the hub read
 * whole serves every check and thread it holds, however many: the hub pages
 * through them all and marks a read it held at its limits
 * (`PULL_READ_INCOMPLETE`). An open pull request held at its limits is not
 * served, so a copy past one page of the query is more complete than the
 * query's own first page.
 *
 * A merged pull request held at its limits is still served as the merged
 * listing gives it when the read that held it wrote every fact that listing
 * reads: a held read keeps the pull request's header, and a fact whose value
 * a later delivery replaced is not served as if that read confirmed it.
 *
 * A pull request's comments alone are listed on the forge when the copy
 * holds none of them (`commentsHeld` false), holds one without its link, or
 * holds a read held at its limits, whose comments an earlier read may have
 * left (`heldComments`). The caller checks any comment author
 * permissions against GitHub under its own credential. The base branch's live tip
 * (`baseTipOid`) is not served either: the hub cannot read a branch, so a
 * reader that needs it reads it (`sources/pr-files.ts`), through the
 * checkout's clone on an enrolled tick (`clone-reads.ts`).
 *
 * Beside the query, each open pull request the copy served gives the tick
 * its unresolved thread count, for the thread samples (`servedThreads`),
 * and, where the copy listed them whole at the head it holds, its changed
 * files, for serialization (`servedFiles`), which takes them only while the
 * base branch's live tip is the base commit they were listed at.
 */
import { parseMs } from "../../shared/time.ts";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { HubHeld } from "./hub-tick.ts";
import type { MergedPr } from "./types.ts";

/** The value of `held`'s fact `name`; `undefined` when it holds none. */
const fact = (held: HubHeld, name: string): unknown => held.facts[name]?.value;

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** The pull request number a held target names; null for another target. */
function pullNumber(held: Pick<HubHeld, "target">): number | null {
  const match = /^pull:(\d+)$/.exec(held.target);
  const number = Number(match?.[1]);
  return match !== null && Number.isSafeInteger(number) && number > 0
    ? number
    : null;
}

/** The facts under `prefix` with a value, keyed by what follows it; null when one does not read as a record. */
function family(
  held: HubHeld,
  prefix: string,
): Array<[string, Record<string, unknown>]> | null {
  const out: Array<[string, Record<string, unknown>]> = [];
  for (const [name, entry] of Object.entries(held.facts)) {
    if (!name.startsWith(prefix) || entry.value === null) continue;
    if (!isRecord(entry.value)) return null;
    out.push([name.slice(prefix.length), entry.value]);
  }
  return out;
}

/**
 * Complete conversation comments, oldest first; null for a copy the hub
 * read at its limits, whose comments an earlier read may have left behind.
 * The reader verifies repository permissions using its own credential.
 */
export function heldComments(held: HubHeld): Record<string, unknown>[] | null {
  if (incomplete(held) !== null || fact(held, "commentsHeld") !== true)
    return null;
  const out: Record<string, unknown>[] = [];
  for (const [name, entry] of Object.entries(held.facts)) {
    if (!name.startsWith("comment:") || entry.value === null) continue;
    const comment = listedComment(name, entry.value);
    if (comment === null) return null;
    out.push(comment);
  }
  return out.sort((a, b) => (a.id as number) - (b.id as number));
}

/** One held comment (`comment:<id>`) in the comment listing's shape; null when it is not served (`heldComments`). */
function listedComment(
  name: string,
  comment: unknown,
): Record<string, unknown> | null {
  const id = Number(name.slice("comment:".length));
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !isRecord(comment) ||
    typeof comment.body !== "string" ||
    !("url" in comment)
  )
    return null;
  const strings: Record<string, string> = {};
  for (const [from, to] of [
    ["association", "author_association"],
    ["createdAt", "created_at"],
    ["updatedAt", "updated_at"],
    ["url", "html_url"],
    ["body", "body"],
  ] as const) {
    const value = text(comment[from]);
    if (value !== null) strings[to] = value;
  }
  return { id, user: { login: text(comment.author) ?? "ghost" }, ...strings };
}

const CHECK_CONCLUSION = (value: unknown): string | null =>
  typeof value === "string" ? value.toUpperCase() : null;

/**
 * The latest run of each name in each suite on `head` (the highest id, as
 * GitHub numbers a rerun after its first run), in the rollup's shape; null
 * when one on `head` was kept before the copy kept its link and suite, or
 * two of one name on `head` have no suite, so a rerun cannot be told from
 * another check. A run on an earlier head is not read: the copy may keep one
 * from before it kept those fields until its next read replaces it.
 */
function latestRuns(
  checks: ReadonlyArray<[string, Record<string, unknown>]>,
  head: string,
): unknown[] | null {
  const latest = new Map<string, { id: number; run: unknown }>();
  for (const [id, check] of checks) {
    if (typeof check.head !== "string") return null;
    if (check.head !== head) continue;
    if (!("url" in check) || !("suite" in check)) return null;
    const key = JSON.stringify([check.suite, check.name]);
    const number = Number(id);
    if (check.suite === null && latest.has(key)) return null;
    if ((latest.get(key)?.id ?? -1) > number) continue;
    latest.set(key, {
      id: number,
      run: {
        __typename: "CheckRun",
        name: check.name,
        detailsUrl: check.url,
        conclusion: CHECK_CONCLUSION(check.conclusion),
      },
    });
  }
  return [...latest.values()].map((one) => one.run);
}

/** Each status context on `head`, in the rollup's shape; null when one on `head` was kept before the copy kept its link. A status on an earlier head is not read. */
function statusContexts(
  statuses: ReadonlyArray<[string, Record<string, unknown>]>,
  head: string,
): unknown[] | null {
  if (statuses.some(([, status]) => typeof status.head !== "string"))
    return null;
  const current = statuses.filter(([, status]) => status.head === head);
  if (current.some(([, status]) => !("url" in status))) return null;
  return current.map(([context, status]) => ({
    __typename: "StatusContext",
    context,
    targetUrl: status.url,
    state: CHECK_CONCLUSION(status.state),
  }));
}

/** What the copy gives of one pull request, or why not: `not-held` when it holds it only in part or out of date, as it may; `malformed` when a fact it holds does not read. */
export type Held<T> = Outcome<T, "not-held" | "malformed">;

const notHeld = (number: number, why: string): Held<never> =>
  failed("not-held", `the copy of PR #${number} ${why}`);

/**
 * The head commit's checks as the query's rollup gives them: the latest
 * run of each name in each suite, and each status context; `undefined` when
 * the head reports none, as the query gives no rollup then. Not held when
 * one on the head was kept before the copy kept its link; malformed when a
 * check or status the copy holds does not read.
 */
function rollup(
  held: HubHeld,
  head: string,
  number: number,
): Held<unknown[] | undefined> {
  const checks = family(held, "check:");
  const statuses = family(held, "status:");
  if (checks === null || statuses === null)
    return failed(
      "malformed",
      `a check or status of PR #${number} does not read`,
    );
  const runs = latestRuns(checks, head);
  const contexts = statusContexts(statuses, head);
  if (runs === null || contexts === null)
    return notHeld(number, "holds its checks only in part");
  const all = [...runs, ...contexts];
  return ok(all.length === 0 ? undefined : all);
}

/** How many of the review threads are unresolved; not held without an inventory. */
function unresolved(held: HubHeld, number: number): Held<number> {
  if (fact(held, "threadInventory") === undefined)
    return notHeld(number, "holds no thread inventory");
  const threads = family(held, "thread:");
  if (threads === null)
    return failed("malformed", `a thread of PR #${number} does not read`);
  return ok(threads.filter(([, thread]) => thread.resolved === false).length);
}

/** The issues it closes, with whether one page held them all; not held when its details were never read. */
function closing(
  held: HubHeld,
  number: number,
): Held<{
  closing: Array<{ number: number; repository: string }>;
  closingComplete: boolean;
}> {
  const value = fact(held, "closing");
  if (value === undefined)
    return notHeld(number, "holds no closing references");
  const refs = isRecord(value) && Array.isArray(value.refs) ? value.refs : [];
  const read = refs.filter(
    (ref): ref is { number: number; repository: string } =>
      isRecord(ref) &&
      typeof ref.number === "number" &&
      typeof ref.repository === "string",
  );
  if (
    !isRecord(value) ||
    !Array.isArray(value.refs) ||
    read.length !== refs.length ||
    typeof value.complete !== "boolean"
  )
    return failed(
      "malformed",
      `the closing references of PR #${number} do not read`,
    );
  return ok({ closing: read, closingComplete: value.complete });
}

const MERGEABLE = new Map<unknown, string>([
  [true, "MERGEABLE"],
  [false, "CONFLICTING"],
  [null, "UNKNOWN"],
]);

/** A pull request's author in the listing's shape: a bot's login as `app/<name>`. */
function author(login: unknown): {
  author?: { login: string; is_bot: boolean };
} {
  if (typeof login !== "string" || login === "") return {};
  const bot = login.endsWith("[bot]");
  return {
    author: {
      login: bot ? `app/${login.slice(0, -"[bot]".length)}` : login,
      is_bot: bot,
    },
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isNames = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isText);

/** The facts of the listing that read directly, each by its fact's name. */
const FIELDS = {
  url: isText,
  title: isText,
  headRef: isText,
  created: isText,
  head: isText,
  updatedAt: isText,
  baseRef: isText,
  baseHead: isText,
  draft: (value: unknown): value is boolean => typeof value === "boolean",
  mergeable: (value: unknown): value is boolean | null => MERGEABLE.has(value),
  labels: isNames,
  assignees: isNames,
  headRepo: (value: unknown): value is string | null =>
    value === null || isText(value),
} as const;

type Fields = {
  [K in keyof typeof FIELDS]: (typeof FIELDS)[K] extends (
    value: unknown,
  ) => value is infer T
    ? T
    : never;
};

/** Each of `FIELDS` as the copy holds it; not held when one is missing, malformed when one does not read. */
function fields(held: HubHeld, number: number): Held<Fields> {
  const out: Record<string, unknown> = {};
  for (const [name, reads] of Object.entries(FIELDS)) {
    const value = fact(held, name);
    if (value === undefined) return notHeld(number, `holds no ${name}`);
    if (!reads(value))
      return failed("malformed", `the ${name} of PR #${number} does not read`);
    out[name] = value;
  }
  return ok(out as Fields);
}

/**
 * Why the copy of a pull request listed as open is not served as open:
 * it is closed or merged in the copy (the repository's listing lags its
 * pull requests), or its mergeability was read for another head than the
 * one it holds now (a push the copy took since), which a direct read would
 * not pair; null when neither.
 */
function outOfDate(
  held: HubHeld,
  number: number,
  head: string,
): Held<never> | null {
  if (
    !held.open ||
    fact(held, "state") !== "open" ||
    fact(held, "merged") === true
  )
    return notHeld(number, "is no longer open");
  if (fact(held, "mergeableHead") !== head)
    return notHeld(number, "holds a mergeability read for another head");
  return null;
}

/** Why a copy is not a whole merged pull request, or null when it is one. */
function mergeRefusal(
  held: HubHeld,
  number: number,
  withLabels: boolean,
  t: { mergedAt: string },
): Held<never> | null {
  if (held.open || fact(held, "merged") !== true)
    return notHeld(number, "is not merged");
  if (fact(held, "mergeCommit") === undefined)
    return notHeld(number, "holds no merge commit");
  // The head commit anchors the follow-up's branch match; a copy without it is held in part.
  const headFact = fact(held, "head");
  if (headFact === undefined) return notHeld(number, "holds no head");
  if (!isText(headFact))
    return failed("malformed", `the head of PR #${number} does not read`);
  // GitHub's empty description is held as null; no fact is a copy held in part.
  const body = fact(held, "body");
  if (withLabels && body === undefined) return notHeld(number, "holds no body");
  if (!Number.isFinite(parseMs(t.mergedAt)))
    return failed("malformed", `the mergedAt of PR #${number} does not read`);
  if (withLabels && body !== null && typeof body !== "string")
    return failed("malformed", `the body of PR #${number} does not read`);
  return null;
}

/**
 * A merged pull request as the merged listing gives it (`mergedSince`,
 * `forge.ts`), its labels and description where `withLabels` (the listing
 * reads them where the repository turns dispatch labels on); not held when
 * the copy holds a field only in part or does not hold it merged. It carries
 * no update time: the copy's moves with the pull request's own reads, not
 * with each comment delivery, so it is never paired with markers a tick
 * kept at an update time (`merge-reads.ts`); its markers are read from its
 * comments.
 */
export function heldMerge(held: HubHeld, withLabels: boolean): Held<MergedPr> {
  const number = mergedPull(held, withLabels);
  if (!number.ok) return number;
  const read = mergeTexts(held, number.value);
  if (!read.ok) return read;
  const refusal = mergeRefusal(held, number.value, withLabels, read.value);
  if (refusal !== null) return refusal;
  const labelled = withLabels ? mergeLabels(held, number.value) : ok(null);
  if (!labelled.ok) return labelled;
  const t = read.value;
  const body = fact(held, "body");
  return ok({
    number: number.value,
    url: t.url,
    title: t.title,
    head: t.headRef,
    ...mergeCommits(held),
    mergedAt: t.mergedAt,
    createdAt: t.created,
    ...(labelled.value === null
      ? {}
      : { labels: labelled.value, body: text(body) ?? "" }),
  });
}

function mergeCommits(held: HubHeld): { headOid?: string; mergeOid?: string } {
  const headOid = text(fact(held, "head"));
  const mergeOid = text(fact(held, "mergeCommit"));
  return {
    ...(headOid === null ? {} : { headOid }),
    ...(mergeOid === null ? {} : { mergeOid }),
  };
}

/** The texts a merged listing gives of PR `number`, from the copy; not held when one is missing. */
function mergeTexts(
  held: HubHeld,
  number: number,
): Held<Record<"url" | "title" | "headRef" | "created" | "mergedAt", string>> {
  const out: Record<string, string> = {};
  for (const name of ["url", "title", "headRef", "created", "mergedAt"]) {
    const value = fact(held, name) ?? null;
    if (value === null) return notHeld(number, `holds no ${name}`);
    if (!isText(value))
      return failed("malformed", `the ${name} of PR #${number} does not read`);
    out[name] = value;
  }
  return ok(
    out as Record<"url" | "title" | "headRef" | "created" | "mergedAt", string>,
  );
}

/** The labels of PR `number`, from the copy; not held when it holds none. */
function mergeLabels(held: HubHeld, number: number): Held<string[]> {
  const names = fact(held, "labels");
  if (names === undefined) return notHeld(number, "holds no labels");
  return isNames(names)
    ? ok(names)
    : failed("malformed", `the labels of PR #${number} do not read`);
}

/** Why the hub held its last read of `held` at its limits; null when it held it whole. */
function incomplete(held: HubHeld): string | null {
  const hold = fact(held, PULL_READ_INCOMPLETE);
  return typeof hold === "string" ? hold : null;
}

/** The number of the pull request `held` is, when the hub held its read whole; malformed for another target, not held for a read it held at its limits. */
function wholePull(held: HubHeld): Held<number> {
  const number = pullNumber(held);
  if (number === null)
    return failed("malformed", `${held.target} is not a pull request`);
  const hold = incomplete(held);
  return hold !== null
    ? notHeld(number, `is incomplete (${hold})`)
    : ok(number);
}

/** The facts the merged listing reads of a merge, its labels and description apart. */
const MERGE_FACTS = [
  "url",
  "title",
  "headRef",
  "created",
  "merged",
  "mergedAt",
  "mergeCommit",
  "head",
] as const;

/**
 * The number of the merged pull request `held` is, when the copy holds what
 * the merged listing reads of it: a read the hub held whole, or one it held
 * at its limits (`PULL_READ_INCOMPLETE`) that still wrote the pull request's
 * header, which carries every one of those facts. A held read keeps its
 * header, so each of those facts, its labels and description where
 * `withLabels`, must be the value that read wrote: one an earlier read left
 * behind, or a later delivery replaced, is not served. The hold and the fact
 * share `copiedAt` when one write wrote both, and `confirmedAt` rules out a
 * fact a webhook replaced before the hold. Malformed for another target.
 */
function mergedPull(held: HubHeld, withLabels: boolean): Held<number> {
  const number = pullNumber(held);
  const whole = wholePull(held);
  if (whole.ok || number === null) return whole;
  const hold = held.facts[PULL_READ_INCOMPLETE];
  const at = hold?.confirmedAt ?? null;
  const written = hold?.copiedAt ?? null;
  const names = withLabels ? [...MERGE_FACTS, "labels", "body"] : MERGE_FACTS;
  const confirmed = names.every((name) => {
    const one = held.facts[name];
    return (
      at !== null &&
      written !== null &&
      one?.confirmedAt === at &&
      one?.copiedAt === written
    );
  });
  return confirmed ? ok(number) : whole;
}

/**
 * The unresolved review threads of each open pull request the copy served
 * (`heldOpenPull`), by number: the thread samples count them there. A count
 * reads no comment, so no author's association bears on it, as on the
 * forge's own count.
 */
export function servedThreads(
  nodes: readonly Record<string, unknown>[],
): Map<number, number> {
  const held = new Map<number, number>();
  for (const node of nodes)
    if (
      typeof node.number === "number" &&
      typeof node.unresolvedThreads === "number"
    )
      held.set(node.number, node.unresolvedThreads);
  return held;
}

/**
 * The changed files of each open pull request the copy served, by number,
 * where the copy listed them in full at the head and base it holds
 * (`files`): serialization places the pull request in its areas by them. A
 * listing at an earlier head, base branch or base commit, cut at the
 * forge's limit, not read by the hub or that does not read is left out, and
 * the pull request's files are listed on the forge.
 */
export function servedFiles(
  pulls: ReadonlyMap<number, HubHeld>,
): Map<number, string[]> {
  const held = new Map<number, string[]>();
  for (const [number, copy] of pulls) {
    const files = fact(copy, "files");
    if (
      !isRecord(files) ||
      !["head", "baseRef", "baseHead"].every(
        (name) => isText(files[name]) && files[name] === fact(copy, name),
      ) ||
      files.complete !== true ||
      !Array.isArray(files.names) ||
      !files.names.every((name) => typeof name === "string" && name !== "")
    )
      continue;
    held.set(number, files.names as string[]);
  }
  return held;
}

/**
 * An open pull request as the repository's query lists it, for the
 * repository `slug`; not held when the copy holds it only in part or out
 * of date, malformed when a fact does not read.
 */
export function heldOpenPull(
  held: HubHeld,
  slug: string,
): Held<Record<string, unknown>> {
  // Validate these families before any incomplete pull or required-field
  // refusal: a malformed record means the copy cannot safely serve any
  // partial view of this pull request.
  if (family(held, "check:") === null || family(held, "status:") === null)
    return failed(
      "malformed",
      `a check or status of PR #${pullNumber(held) ?? "?"} does not read`,
    );
  const whole = wholePull(held);
  if (!whole.ok) return whole;
  const number = whole.value;
  const read = fields(held, number);
  if (!read.ok) return read;
  const f = read.value;
  // A check or status that does not read is malformed whatever else the
  // copy lacks, so it is never read on its own as a copy held in part.
  const rolled = rollup(held, f.head, number);
  if (!rolled.ok && rolled.failure.code === "malformed") return rolled;
  const stale = outOfDate(held, number, f.head);
  if (stale !== null) return stale;
  const threads = unresolved(held, number);
  if (!threads.ok) return threads;
  const closes = closing(held, number);
  if (!closes.ok) return closes;
  if (!rolled.ok) return rolled;
  const checks = rolled.value;
  return ok({
    number,
    url: f.url,
    title: f.title,
    headRefName: f.headRef,
    createdAt: f.created,
    body: text(fact(held, "body")) ?? "",
    headRefOid: f.head,
    baseRefName: f.baseRef,
    baseRefOid: f.baseHead,
    mergeable: MERGEABLE.get(f.mergeable),
    updatedAt: f.updatedAt,
    isDraft: f.draft,
    isCrossRepository:
      f.headRepo === null || f.headRepo.toLowerCase() !== slug.toLowerCase(),
    ...author(fact(held, "author")),
    assignees: f.assignees.map((login) => ({ login })),
    ...(checks === undefined ? {} : { statusCheckRollup: checks }),
    unresolvedThreads: threads.value,
    ...closes.value,
    labels: f.labels.map((name) => ({ name })),
  });
}
