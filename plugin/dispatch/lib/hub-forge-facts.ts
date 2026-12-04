/**
 * The hub's copy of a pull request in the shapes the tick's forge readers
 * take apart: an open one as the repository's query lists it
 * (`forge-batch.ts`, `listedPullRequest`), a merged one as the merged
 * listing gives it (`forge.ts`, `mergedSince`), and its conversation's
 * comments as the comment listing gives them (`restComment`). The hub keeps
 * GitHub's REST facts (`plugin/hub/core/world-facts.ts`); each is turned
 * into the field the query reads:
 *
 * | Query field | From the copy |
 * | --- | --- |
 * | `mergeable` | `true` `MERGEABLE`, `false` `CONFLICTING`, `null` (GitHub is computing it) `UNKNOWN` |
 * | `author` | its login, a bot's `name[bot]` as `app/name` |
 * | `isCrossRepository` | whether the head's repository is another one, or gone |
 * | `statusCheckRollup` | the head commit's latest check run of each name in each suite, and its statuses |
 * | `unresolvedThreads` | the unresolved threads of the thread inventory |
 * | `closing`, `closingComplete` | the issues it closes, as its details read found them |
 *
 * Nothing is served that the copy does not hold whole. Each function
 * answers `null` where it cannot rebuild what the query would give: a fact
 * missing, written before the copy kept the field the query reads (a
 * check's link, a comment's link), more checks or threads than one page of
 * the query holds, no thread inventory, or a copy that holds none of its
 * comments (`commentsHeld` false). The caller then reads the forge itself.
 * The repository's query does not read the base branch's live tip
 * (`baseTipOid`) from the copy either: the hub cannot read a branch, so a
 * reader that needs it reads it (`sources/pr-files.ts`).
 */
import { isRecord } from "../../shared/guards.ts";
import type { HubHeld } from "./hub-tick.ts";
import type { MergedPr } from "./types.ts";

/** The most checks, review threads and closing references one pull request's page of the query holds. */
const QUERY_ITEMS = 100;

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
 * The conversation's comments in the comment listing's shape, oldest
 * first; null when the copy holds none of them or one was kept before the
 * copy kept a comment's link.
 */
export function heldComments(held: HubHeld): Record<string, unknown>[] | null {
  if (fact(held, "commentsHeld") !== true) return null;
  const out: Record<string, unknown>[] = [];
  for (const [name, entry] of Object.entries(held.facts)) {
    if (!name.startsWith("comment:") || entry.value === null) continue;
    const id = Number(name.slice("comment:".length));
    const comment = entry.value;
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
    out.push({
      id,
      user: { login: text(comment.author) ?? "ghost" },
      ...strings,
    });
  }
  return out.sort((a, b) => (a.id as number) - (b.id as number));
}

const CHECK_CONCLUSION = (value: unknown): string | null =>
  typeof value === "string" ? value.toUpperCase() : null;

/** The latest run of each name in each suite on `head` (the highest id, as GitHub numbers a rerun after its first run), in the rollup's shape; null when one was kept before the copy kept its link and suite. */
function latestRuns(
  checks: ReadonlyArray<[string, Record<string, unknown>]>,
  head: string,
): unknown[] | null {
  const latest = new Map<string, { id: number; run: unknown }>();
  for (const [id, check] of checks) {
    if (!("url" in check) || !("suite" in check)) return null;
    const key = JSON.stringify([check.suite, check.name]);
    const number = Number(id);
    if (check.head !== head || (latest.get(key)?.id ?? -1) > number) continue;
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

/** Each status context on `head`, in the rollup's shape; null when one was kept before the copy kept its link. */
function statusContexts(
  statuses: ReadonlyArray<[string, Record<string, unknown>]>,
  head: string,
): unknown[] | null {
  if (statuses.some(([, status]) => !("url" in status))) return null;
  return statuses
    .filter(([, status]) => status.head === head)
    .map(([context, status]) => ({
      __typename: "StatusContext",
      context,
      targetUrl: status.url,
      state: CHECK_CONCLUSION(status.state),
    }));
}

/**
 * The head commit's checks as the query's rollup gives them: the latest
 * run of each name in each suite, and each status context; `undefined` when
 * the head reports none, as the query gives no rollup then; null when one
 * was kept before the copy kept its link, or there are more than one page
 * of the query holds.
 */
function rollup(held: HubHeld, head: string): unknown[] | null | undefined {
  const checks = family(held, "check:");
  const statuses = family(held, "status:");
  const runs = checks === null ? null : latestRuns(checks, head);
  const contexts = statuses === null ? null : statusContexts(statuses, head);
  if (runs === null || contexts === null) return null;
  const all = [...runs, ...contexts];
  if (all.length > QUERY_ITEMS) return null;
  return all.length === 0 ? undefined : all;
}

/** How many of the review threads are unresolved; null without an inventory, or with more than one page of the query holds. */
function unresolved(held: HubHeld): number | null {
  if (fact(held, "threadInventory") === undefined) return null;
  const threads = family(held, "thread:");
  if (threads === null || threads.length > QUERY_ITEMS) return null;
  return threads.filter(([, thread]) => thread.resolved === false).length;
}

/** The issues it closes, with whether one page held them all; null when its details were never read. */
function closing(held: HubHeld): {
  closing: Array<{ number: number; repository: string }>;
  closingComplete: boolean;
} | null {
  const value = fact(held, "closing");
  if (!isRecord(value) || !Array.isArray(value.refs)) return null;
  const refs = value.refs.filter(
    (ref): ref is { number: number; repository: string } =>
      isRecord(ref) &&
      typeof ref.number === "number" &&
      typeof ref.repository === "string",
  );
  if (refs.length !== value.refs.length || typeof value.complete !== "boolean")
    return null;
  return { closing: refs, closingComplete: value.complete };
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

/** Its labels' names, or null when the copy holds none. */
function labels(held: HubHeld): string[] | null {
  const names = fact(held, "labels");
  return Array.isArray(names) && names.every((name) => typeof name === "string")
    ? names
    : null;
}

/** The facts every pull request the query or a listing gives carries; null when one is missing. */
function header(held: HubHeld) {
  const number = pullNumber(held);
  const fields = {
    url: text(fact(held, "url")),
    title: text(fact(held, "title")),
    headRefName: text(fact(held, "headRef")),
    createdAt: text(fact(held, "created")),
  };
  if (number === null || Object.values(fields).some((v) => v === null))
    return null;
  return { number, ...(fields as Record<keyof typeof fields, string>) };
}

/**
 * An open pull request as the repository's query lists it, for the
 * repository `slug`; null when the copy does not hold all of it.
 */
export function heldOpenPull(
  held: HubHeld,
  slug: string,
): Record<string, unknown> | null {
  const top = header(held);
  const head = text(fact(held, "head"));
  const updatedAt = text(fact(held, "updatedAt"));
  const baseRefName = text(fact(held, "baseRef"));
  const baseRefOid = text(fact(held, "baseHead"));
  const draft = fact(held, "draft");
  const mergeable = MERGEABLE.get(fact(held, "mergeable"));
  const names = labels(held);
  const headRepo = fact(held, "headRepo");
  const threads = unresolved(held);
  const closes = closing(held);
  if (
    top === null ||
    head === null ||
    updatedAt === null ||
    baseRefName === null ||
    baseRefOid === null ||
    typeof draft !== "boolean" ||
    mergeable === undefined ||
    names === null ||
    (headRepo !== null && typeof headRepo !== "string") ||
    threads === null ||
    closes === null
  )
    return null;
  const checks = rollup(held, head);
  if (checks === null) return null;
  return {
    ...top,
    body: text(fact(held, "body")) ?? "",
    headRefOid: head,
    baseRefName,
    baseRefOid,
    mergeable,
    updatedAt,
    isDraft: draft,
    isCrossRepository:
      headRepo === null || headRepo.toLowerCase() !== slug.toLowerCase(),
    ...author(fact(held, "author")),
    ...(checks === undefined ? {} : { statusCheckRollup: checks }),
    unresolvedThreads: threads,
    ...closes,
    labels: names.map((name) => ({ name })),
  };
}

/**
 * A merged pull request as the merged listing gives it, its labels and
 * description where `withLabels` asks for them, as the listing reads them
 * then; null when the copy does not hold all of it or it is not merged.
 * It carries no update time: the copy's moves with the pull request's own
 * facts, not with a comment, so a kept reading of its markers is never
 * reused on it (`merge-reads.ts`); its markers are read from its comments.
 */
export function heldMerge(held: HubHeld, withLabels: boolean): MergedPr | null {
  const top = header(held);
  const mergedAt = text(fact(held, "mergedAt"));
  const names = labels(held);
  if (
    top === null ||
    fact(held, "merged") !== true ||
    mergedAt === null ||
    (withLabels && names === null)
  )
    return null;
  return {
    number: top.number,
    url: top.url,
    title: top.title,
    head: top.headRefName,
    mergedAt,
    createdAt: top.createdAt,
    ...(withLabels
      ? { labels: names as string[], body: text(fact(held, "body")) ?? "" }
      : {}),
  };
}
