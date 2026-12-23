/**
 * The legacy form of a GitHub `related` link, and its migration to GitHub's
 * own related links.
 *
 * Earlier versions of the adapter recorded a related link as a comment on
 * each issue, `<!-- jig:related <owner>/<repo>#<n> -->`, because GitHub had
 * no such link. GitHub's `addRelatesTo` is the link now; the adapter still
 * reads a trusted comment as a link until `migrateRelations` has converted
 * it, and that conversion marks the comment superseded, so it is read no
 * more.
 */

import { VOUCHED_ASSOCIATIONS } from "../../../../../../plugin/shared/author-association.ts";
import {
  type Clock,
  systemClock,
} from "../../../../../../plugin/shared/clock.ts";
import { valueAt } from "../../../../../../plugin/shared/guards.ts";
import { isoFromMs } from "../../../../../../plugin/shared/time.ts";
import {
  type IssueRef,
  type Repo,
  keyOf,
  repoOf,
  slug,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import type { RelationMigration } from "../../../../../../plugin/shared/tracker/port.ts";
import {
  type RepositoryAuthorTrust,
  repositoryAuthorTrust,
} from "../../trusted-authors.ts";
import { collaboratorPermission } from "./assigner.ts";
import type { Client } from "./client.ts";
import { PAGE, onePage, record, str } from "./read.ts";
import { GitHubApiError, pageAll } from "./transport.ts";

/**
 * The least time between content-creating writes. GitHub's secondary limit
 * allows about 80 a minute; a second between writes keeps this migration at
 * 60 and leaves room for other processes using the credential.
 */
export const MIGRATION_WRITE_SPACING_MS = 1000;

/** The marker of a legacy `related` comment; the other issue is always qualified. */
const LEGACY_MARKER =
  /<!-- jig:related ([A-Za-z0-9-]+\/[A-Za-z0-9._-]+#[1-9]\d*) -->/g;

interface LegacyComment {
  id: string;
  body: string;
  association: string;
  self: boolean;
  login: string;
  accountType: string;
}

/** The issues a comment body relates its issue to, as qualified keys. */
export function legacyTargets(body: string): string[] {
  return [...body.matchAll(LEGACY_MARKER)].map((m) => m[1] as string);
}

/**
 * A comment's body once the links to `converted` are native: each of their
 * markers becomes a superseded one, which is no longer read, and everything
 * else in the comment (another link's marker, a person's words) stays.
 */
function supersededBody(body: string, converted: string[]): string {
  return body.replace(LEGACY_MARKER, (marker, target: string) =>
    converted.includes(target)
      ? `<!-- jig:related-superseded ${target} -->`
      : marker,
  );
}

const SCAN = `
query TrackerLegacyRelated($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 25, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number
        relatesTo(first: ${PAGE}) { pageInfo { hasNextPage } nodes { number repository { nameWithOwner } } }
        comments(first: ${PAGE}) {
          pageInfo { hasNextPage }
          nodes { id body authorAssociation viewerDidAuthor author { __typename login } }
        }
      }
    }
  }
}`;

export const ADD_RELATES_TO = `mutation TrackerAddRelatesTo($issueId: ID!, $relatedIssueId: ID!) {
  addRelatesTo(input: { issueId: $issueId, relatedIssueId: $relatedIssueId }) { issue { id } }
}`;

const UPDATE_COMMENT = `mutation TrackerUpdateComment($id: ID!, $body: String!) {
  updateIssueComment(input: { id: $id, body: $body }) { issueComment { id } }
}`;

/** Every comment of the issue, as the scan could not hold them in one page. */
const COMMENTS = `
query TrackerComments($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id
      comments(first: ${PAGE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id body authorAssociation viewerDidAuthor author { __typename login } }
      }
    }
  }
}`;

function commentOf(v: unknown, where: string): LegacyComment {
  const n = record(v, where);
  const login = valueAt(n.author, "login");
  const accountType = valueAt(n.author, "__typename");
  return {
    id: str(n.id, `${where}.id`),
    body: str(n.body, `${where}.body`),
    association:
      typeof n.authorAssociation === "string" ? n.authorAssociation : "",
    self: n.viewerDidAuthor === true,
    login: typeof login === "string" ? login : "",
    accountType: typeof accountType === "string" ? accountType : "",
  };
}

/** The comments of one scanned issue; the scan holds a page, so a longer list is read in full. */
async function commentsOf(
  client: Client,
  issue: Record<string, unknown>,
  ref: IssueRef,
  signal?: AbortSignal,
): Promise<LegacyComment[]> {
  const key = keyOf(ref, client.home);
  const held = record(issue.comments, `${key}.comments`);
  const more =
    record(held.pageInfo, `${key}.comments.pageInfo`).hasNextPage === true;
  const nodes = more
    ? await pageAll(
        client.transport,
        COMMENTS,
        { owner: ref.owner, name: ref.name, number: ref.number },
        (d) => valueAt(d, "repository", "issue", "comments"),
        `comments of ${key}`,
        signal,
      )
    : onePage(held, `${key}.comments`);
  return nodes.map((c, n) => commentOf(c, `comments of ${key}[${n}]`));
}

interface TargetDecision {
  targets: string[];
  skip?: "no-write-access" | "unverified";
}

async function verifiedTargets(
  comment: LegacyComment,
  trust: RepositoryAuthorTrust,
  signal?: AbortSignal,
): Promise<TargetDecision> {
  const targets = legacyTargets(comment.body);
  if (targets.length === 0 || comment.self) return { targets };
  if (!VOUCHED_ASSOCIATIONS.has(comment.association)) return { targets: [] };
  const writer = await trust(
    comment.login,
    comment.association,
    null,
    comment.accountType,
  );
  signal?.throwIfAborted();
  if (writer === true) return { targets };
  return {
    targets,
    skip: writer === null ? "unverified" : "no-write-access",
  };
}

/** One skipped entry per distinct target of a comment whose author is not trusted. */
function skippedOf(
  client: Client,
  key: string,
  comment: string,
  targets: string[],
  reason: NonNullable<TargetDecision["skip"]>,
): RelationMigration["skipped"] {
  return [...new Set(targets)].map((target) => ({
    issue: key,
    related: keyOf(client.ref(target), client.home),
    comment,
    reason,
  }));
}

/** The keys an issue already has a native related link to. */
function nativeLinks(
  issue: Record<string, unknown>,
  key: string,
  home: Repo,
): string[] {
  return onePage(issue.relatesTo, `${key}.relatesTo`).map((n) => {
    const r = record(n, `${key}.relatesTo`);
    const repo = record(r.repository, `${key}.relatesTo.repository`);
    return keyOf(
      {
        ...repoOf(str(repo.nameWithOwner, `${key}.relatesTo`)),
        number: Number(r.number),
      },
      home,
    );
  });
}

/** How a run migrates relations: a dry run, and the pacing clock. */
export interface MigrateRelationsOptions {
  dryRun?: boolean;
  /** The clock and waits of the write pacing; default `systemClock`. */
  clock?: Clock;
}

function isRateLimited(err: unknown): err is GitHubApiError {
  return err instanceof GitHubApiError && err.code === "rate-limited";
}

/**
 * Convert every trusted legacy `related` comment of the repository into a
 * native related link, then mark the comment superseded. Safe to run again:
 * a comment already marked is no longer found, a link already native is not
 * written twice, and a run that stopped between the link and the comment
 * finds the link native and only marks the comment. Writes are paced a
 * second apart, and a rate-limit refusal stops the run with `stopped` set
 * and the rest left for a later run.
 */
export async function migrateRelations(
  client: Client,
  opts: MigrateRelationsOptions = {},
  signal?: AbortSignal,
): Promise<RelationMigration> {
  const { home } = client;
  const dryRun = opts.dryRun === true;
  const clock = opts.clock ?? systemClock;
  const report: RelationMigration = {
    dryRun,
    scanned: 0,
    links: [],
    converted: [],
    unresolved: [],
    unmarked: [],
    skipped: [],
  };
  /** Writes a dry run would send, counted once per mutation. */
  let plannedWrites = 0;
  /** When the last write ended, for pacing this run's writes. */
  let lastWriteAt: number | null = null;
  let currentKey = slug(home);
  const linked = new Set<string>();
  const trust = repositoryAuthorTrust(slug(home), {
    ...(signal === undefined ? {} : { signal }),
    permissionStore: null,
    readPermission: (_repo, login, options) =>
      collaboratorPermission(client, login, options.signal),
  });

  /** Stop the run on a rate-limit refusal, naming where it stopped and when to resume. */
  function stop(
    err: GitHubApiError,
    issue: string,
    related: string[],
    comment?: string,
  ): void {
    if (report.stopped !== undefined) return;
    const until =
      err.until ??
      (err.retryAfterMs === null ? null : clock.now() + err.retryAfterMs);
    report.stopped = {
      issue,
      related,
      ...(comment === undefined ? {} : { comment }),
      reason: err.message,
      retryAt: until === null ? null : isoFromMs(until),
    };
  }

  /** Wait until the next write fits the content-creation spacing. */
  async function paceWrite(): Promise<void> {
    if (lastWriteAt === null) return;
    let wait = lastWriteAt + MIGRATION_WRITE_SPACING_MS - clock.now();
    while (wait > 0 && signal?.aborted !== true) {
      const before = clock.now();
      await clock.sleep(wait, signal);
      if (clock.now() <= before) break;
      wait = lastWriteAt + MIGRATION_WRITE_SPACING_MS - clock.now();
    }
  }

  type LinkResult =
    | { ok: true }
    | { ok: false; why: string }
    | { stopped: true };

  /** Make sure the pair has a native link; reports when it is there or why it cannot be. */
  async function link(
    issue: Record<string, unknown>,
    key: string,
    otherKey: string,
    native: string[],
  ): Promise<LinkResult> {
    const pair = [key, otherKey].sort((a, b) => a.localeCompare(b)).join(" ");
    if (linked.has(pair) || native.includes(otherKey)) {
      linked.add(pair);
      return { ok: true };
    }
    if (otherKey === key)
      return { ok: false, why: "the comment names its own issue" };
    try {
      const found = await client.issue(client.ref(otherKey), "", signal);
      if (found === null)
        return {
          ok: false,
          why: "the issue does not exist or is not visible",
        };
      if (dryRun) plannedWrites++;
      else {
        await paceWrite();
        try {
          await client.mutate(
            ADD_RELATES_TO,
            {
              issueId: str(issue.id, `${key}.id`),
              relatedIssueId: found.issue.id,
            },
            signal,
          );
        } finally {
          lastWriteAt = clock.now();
        }
      }
    } catch (err) {
      // One pair GitHub refuses must not stop the rest; the next run meets it
      // again. A rate limit stops the run before it sends more.
      if (signal?.aborted === true) throw err;
      if (isRateLimited(err)) {
        stop(err, key, [otherKey]);
        return { stopped: true };
      }
      return {
        ok: false,
        why: err instanceof Error ? err.message : String(err),
      };
    }
    report.links.push({ issue: key, related: otherKey });
    linked.add(pair);
    return { ok: true };
  }

  /** Rewrite the comment once, for the links that are native now; an edit it refuses is reported. */
  async function supersede(
    c: LegacyComment,
    key: string,
    done: Array<{ target: string; related: string }>,
  ): Promise<void> {
    if (done.length === 0 || report.stopped !== undefined) return;
    const entries = done.map((d) => ({
      issue: key,
      related: d.related,
      comment: c.id,
    }));
    if (dryRun) {
      plannedWrites++;
      report.converted.push(...entries);
      return;
    }
    try {
      await paceWrite();
      try {
        await client.mutate(
          UPDATE_COMMENT,
          {
            id: c.id,
            body: supersededBody(
              c.body,
              done.map((d) => d.target),
            ),
          },
          signal,
        );
      } finally {
        lastWriteAt = clock.now();
      }
      report.converted.push(...entries);
    } catch (err) {
      // A comment someone else wrote may not be editable. The links are
      // native by now and the comment is still read as the same links, so a
      // later run marks it.
      if (signal?.aborted === true) throw err;
      if (isRateLimited(err)) {
        stop(
          err,
          key,
          done.map((d) => d.related),
          c.id,
        );
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      for (const e of entries) report.unmarked.push({ ...e, reason });
    }
  }

  /** Link each target of a trusted comment, then mark the comment for the links now native. */
  async function convert(
    issue: Record<string, unknown>,
    key: string,
    c: LegacyComment,
    targets: string[],
    native: string[],
  ): Promise<void> {
    const done: Array<{ target: string; related: string }> = [];
    for (const target of new Set(targets)) {
      const otherKey = keyOf(client.ref(target), home);
      const result = await link(issue, key, otherKey, native);
      if ("stopped" in result) return;
      if (result.ok) done.push({ target, related: otherKey });
      else
        report.unresolved.push({
          issue: key,
          related: otherKey,
          why: result.why,
        });
    }
    await supersede(c, key, done);
  }

  try {
    const nodes = await pageAll(
      client.transport,
      SCAN,
      { owner: home.owner, name: home.name },
      (d) => record(record(d.repository, "repository").issues, "issues"),
      "the issues of the repository",
      signal,
    );
    for (const node of nodes) {
      if (report.stopped !== undefined) break;
      const issue = record(node, "issue");
      const ref: IssueRef = { ...home, number: Number(issue.number) };
      const key = keyOf(ref, home);
      currentKey = key;
      report.scanned++;
      let native: string[] | undefined;
      for (const c of await commentsOf(client, issue, ref, signal)) {
        if (report.stopped !== undefined) break;
        const decision = await verifiedTargets(c, trust, signal);
        if (decision.targets.length === 0) continue;
        if (decision.skip !== undefined) {
          report.skipped.push(
            ...skippedOf(client, key, c.id, decision.targets, decision.skip),
          );
          continue;
        }
        native ??= nativeLinks(issue, key, home);
        await convert(issue, key, c, decision.targets, native);
      }
    }
  } catch (err) {
    if (signal?.aborted === true) throw err;
    if (!isRateLimited(err)) throw err;
    stop(err, currentKey, []);
  }
  if (dryRun) {
    report.writes = plannedWrites;
    report.expectedDurationMs =
      Math.max(0, plannedWrites - 1) * MIGRATION_WRITE_SPACING_MS;
  }
  return report;
}
