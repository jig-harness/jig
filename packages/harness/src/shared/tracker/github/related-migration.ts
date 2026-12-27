/**
 * The legacy form of a GitHub `related` link, and its migration to GitHub's
 * own related links.
 *
 * Earlier versions of the adapter recorded a related link as a comment on
 * each issue, `<!-- jig:related <owner>/<repo>#<n> -->`, because GitHub had
 * no such link. GitHub's `addRelatesTo` is the link now; the adapter still
 * reads a trusted comment as a link until `migrateRelations` has converted
 * it and posts a separate comment superseding that marker.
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
import { ADD_COMMENT } from "./comments.ts";
import { PAGE, onePage, record, str } from "./read.ts";
import {
  legacyTargets,
  remainingLegacyTargets,
  supersessionKeys,
} from "./related-markers.ts";
import { GitHubApiError, pageAll } from "./transport.ts";

/**
 * At most 400 content writes in any hour, leaving headroom under GitHub's
 * general limits of 500 per hour and 80 per minute.
 */
export const MIGRATION_WRITE_SPACING_MS = 9_000;

interface LegacyComment {
  id: string;
  body: string;
  association: string;
  self: boolean;
  login: string;
  accountType: string;
}

const relatedPage = (after = "") =>
  `relatesTo(first: ${PAGE}${after}) {
    pageInfo { hasNextPage endCursor }
    nodes { id number repository { nameWithOwner } }
  }`;
export const RELATED_PAGE = relatedPage();

const SCAN = `
query TrackerLegacyRelated($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(first: 25, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number
        ${RELATED_PAGE}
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

const CURRENT_COMMENT = `query TrackerMigrationComment($id: ID!) {
  node(id: $id) { ... on IssueComment { body } }
}`;

const RELATIONS = `query TrackerRelatedPages($id: ID!, $after: String) {
  node(id: $id) {
    ... on Issue {
      ${relatedPage(", after: $after")}
    }
  }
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
  targets: string[],
  trust: RepositoryAuthorTrust,
  signal?: AbortSignal,
): Promise<TargetDecision> {
  if (comment.self) return { targets };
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
export async function nativeLinks(
  client: Client,
  issue: Record<string, unknown>,
  key: string,
  repository: string,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const where = `${key}.relatesTo`;
  const connection = record(issue.relatesTo, where);
  const nodes =
    record(connection.pageInfo, `${where}.pageInfo`).hasNextPage === true
      ? await pageAll(
          (query, variables, requestSignal, idempotent) =>
            variables.after === null
              ? Promise.resolve({ node: { relatesTo: connection } })
              : client.transport(
                  query,
                  variables,
                  requestSignal,
                  idempotent,
                  repository,
                ),
          RELATIONS,
          { id: str(issue.id, `${key}.id`) },
          (data) => valueAt(data, "node", "relatesTo"),
          where,
          signal,
        )
      : onePage(connection, where);
  return new Set(
    nodes.map((n) => {
      const r = record(n, where);
      const repo = record(r.repository, `${where}.repository`);
      return keyOf(
        {
          ...repoOf(str(repo.nameWithOwner, where)),
          number: Number(r.number),
        },
        client.home,
      );
    }),
  );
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
 * native related link, then post a supersession comment. A later run skips
 * superseded markers and only posts the supersession for links already native.
 * A rate-limit refusal stops the paced run with `stopped` set.
 */
export async function migrateRelations(
  client: Client,
  opts: MigrateRelationsOptions = {},
  signal?: AbortSignal,
): Promise<RelationMigration> {
  const { home } = client;
  const dryRun = opts.dryRun === true;
  const clock = opts.clock ?? systemClock;
  // Use elapsed time for spacing and wall time only for the reported retry date.
  const pacingNow =
    opts.clock === undefined ? () => performance.now() : () => clock.now();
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
    propagatePermissionError: isRateLimited,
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
    signal?.throwIfAborted();
    if (lastWriteAt === null) return;
    const deadline = lastWriteAt + MIGRATION_WRITE_SPACING_MS;
    let wait = deadline - pacingNow();
    while (wait > 0) {
      await clock.sleep(wait, signal);
      signal?.throwIfAborted();
      wait = deadline - pacingNow();
    }
  }

  async function write(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<void> {
    try {
      await client.mutate(query, variables, signal);
    } finally {
      lastWriteAt = pacingNow();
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
    native: Set<string>,
  ): Promise<LinkResult> {
    const pair = [key, otherKey].sort((a, b) => a.localeCompare(b)).join(" ");
    if (linked.has(pair) || native.has(otherKey)) {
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
        await write(ADD_RELATES_TO, {
          issueId: str(issue.id, `${key}.id`),
          relatedIssueId: found.issue.id,
        });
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

  type ConfirmedLink = { target: string; related: string };

  /** Post a supersession for the live markers whose links are native now. */
  async function supersede(
    c: LegacyComment,
    issueId: string,
    key: string,
    done: ConfirmedLink[],
  ): Promise<void> {
    if (done.length === 0 || report.stopped !== undefined) return;
    const entry = (d: ConfirmedLink) => ({
      issue: key,
      related: d.related,
      comment: c.id,
    });
    if (dryRun) {
      plannedWrites++;
      report.converted.push(...done.map(entry));
      return;
    }
    let pending = done;
    try {
      await paceWrite();
      // GitHub has no revision precondition on comment updates. Post a
      // separate comment so even edits made after this read are preserved.
      const current = await client.transport(
        CURRENT_COMMENT,
        { id: c.id },
        signal,
        true,
        slug(home),
      );
      const body = str(
        valueAt(current, "node", "body"),
        `comment ${c.id}.body`,
      );
      const targets = new Set(legacyTargets(body));
      pending = done.filter((d) => targets.has(d.target));
      if (pending.length === 0) return;
      await write(ADD_COMMENT, {
        subjectId: issueId,
        body: pending
          .map(
            ({ target }) => `<!-- jig:related-superseded ${c.id} ${target} -->`,
          )
          .join("\n"),
      });
      report.converted.push(...pending.map(entry));
    } catch (err) {
      // The links are native, so a later run can retry the supersession.
      if (signal?.aborted === true) throw err;
      if (isRateLimited(err)) {
        stop(
          err,
          key,
          pending.map((d) => d.related),
          c.id,
        );
        return;
      }
      const reason = err instanceof Error ? err.message : String(err);
      for (const link of pending)
        report.unmarked.push({ ...entry(link), reason });
    }
  }

  /** Link each target of a trusted comment, then mark the comment for the links now native. */
  async function convert(
    issue: Record<string, unknown>,
    key: string,
    c: LegacyComment,
    targets: string[],
    native: Set<string>,
  ): Promise<void> {
    const done: ConfirmedLink[] = [];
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
    await supersede(c, str(issue.id, `${key}.id`), key, done);
  }

  async function verifiedSupersessions(
    comments: LegacyComment[],
  ): Promise<Set<string>> {
    const superseded = new Set<string>();
    for (const comment of comments) {
      const keys = supersessionKeys(comment.body);
      if (keys.length === 0) continue;
      const decision = await verifiedTargets(comment, keys, trust, signal);
      if (decision.skip === undefined) {
        for (const key of decision.targets) superseded.add(key);
      }
    }
    return superseded;
  }

  async function migrateIssue(node: unknown): Promise<void> {
    const issue = record(node, "issue");
    const ref: IssueRef = { ...home, number: Number(issue.number) };
    const key = keyOf(ref, home);
    currentKey = key;
    report.scanned++;
    let native: Set<string> | undefined;
    const comments = await commentsOf(client, issue, ref, signal);
    const superseded = await verifiedSupersessions(comments);
    for (const c of comments) {
      const targets = remainingLegacyTargets(c, superseded);
      if (targets.length === 0) continue;
      try {
        const decision = await verifiedTargets(c, targets, trust, signal);
        if (decision.targets.length === 0) continue;
        if (decision.skip !== undefined) {
          report.skipped.push(
            ...skippedOf(client, key, c.id, decision.targets, decision.skip),
          );
          continue;
        }
        native ??= await nativeLinks(client, issue, key, slug(home), signal);
        await convert(issue, key, c, decision.targets, native);
      } catch (err) {
        if (signal?.aborted === true || !isRateLimited(err)) throw err;
        const related = [
          ...new Set(targets.map((target) => keyOf(client.ref(target), home))),
        ];
        stop(err, key, related, c.id);
      }
      if (report.stopped !== undefined) return;
    }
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
      await migrateIssue(node);
      if (report.stopped !== undefined) break;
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
