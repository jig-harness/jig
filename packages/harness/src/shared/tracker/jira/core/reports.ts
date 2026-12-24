/**
 * The Jira adapter's reads for the fleet metrics and the candidate pools.
 *
 * Every population listing is one JQL query (`jql.ts`) read to its end; the
 * pool counts are one estimate request each, with no issue read. A window is
 * widened by a minute on each side, since JQL dates have minute precision in
 * the credential's profile time zone, and each issue is then kept or dropped
 * by its exact time. A comment search reads every comment of the labelled
 * issues updated in the window and matches the text here: JQL's `comment ~`
 * matches words, and a marker it missed would be a lost finding.
 *
 * The candidate pools and the populations (`openIssues`, `assignedIssues`,
 * `unassignedIssues`, `openPopulation`, which the facet census counts, and an `issuesInWindow`
 * that names no label) are limited to `issue_tracker.jira.pool_issue_types`
 * where it is set. Reads by key, an issue's children and the reads a label
 * defines are not: an epic's accounting needs every type its label carries.
 */

import { childrenUnless } from "../../children-unless.ts";
import type {
  CanonicalState,
  FacetReadOptions,
  FoundComment,
  IssueFact,
  LabelledIssueState,
  LedgerIssue,
  PoolQuery,
  StartedIssueActivity,
} from "../../../../../../../plugin/shared/tracker/port.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import { epicTypesOfLabel } from "../../../../../../../plugin/shared/tracker-labels.ts";
import {
  readSignal,
  refuseStopped,
} from "../../../../../../../plugin/shared/tracker/facets/bounds.ts";
import type {
  CorePoolIssue,
  CoreRelatedIssue,
  CoreTracker,
} from "../../facets/tracker.ts";
import {
  CLOSED_STATE_TYPES,
  TrackerRequestError,
} from "../../../../../../../plugin/shared/tracker/port.ts";
import { fold } from "../../../../../../../plugin/shared/tracker/facets/values.ts";
import { checkPoolQuery, inWindow } from "../../requests.ts";
import type { Client } from "./client.ts";
import { commentAuthor, commentUrl } from "./comments.ts";
import { DISPATCH_FIELDS, dispatchSource } from "./dispatch-source.ts";
import type { JiraFacetStores } from "./facets.ts";
import { type JiraIssue, parseIssue, stateInputOf, record } from "./read.ts";
import {
  fieldOfLabel,
  inProject,
  projectFilter,
  labelOrEpicType,
  KEY,
  keyList,
  noLabel,
  openClause,
  ORDER,
  quote,
  since,
  someLabel,
  startedClause,
  stringList,
  widened,
} from "./jql.ts";
import { offsetPages } from "./offset-pages.ts";
import { relationsOf } from "./relations.ts";
import { abortedError, JiraApiError } from "./error.ts";
import { searchPages } from "./pages.ts";

/** The issue's type by name, as `Issue.nativeType`. */
const nativeTypeOf = (issue: JiraIssue): string | null =>
  issue.issueType?.name ?? null;

type ReportOps = Pick<
  CoreTracker,
  | "issuesByKeys"
  | "issuesInWindow"
  | "startedIssueActivity"
  | "commentsContaining"
  | "issueComments"
  | "ledger"
  | "labelledIssues"
  | "openIssues"
  | "openChildren"
  | "poolIssue"
  | "assignedIssues"
  | "unassignedIssues"
  | "unassignedCount"
  | "openPopulation"
  | "poolScopeCounts"
  | "dispatchSource"
  | "epicOutlines"
  | "relatedIssues"
>;

/** The ancestors the attribution walk reads; a further one fails the read. */
const PARENT_DEPTH = 5;
/** Keys per `key in (...)` query. */
const BATCH = 50;

/** The keys a JQL error says do not exist, among `asked`. */
function missingKeys(err: unknown, asked: ReadonlyArray<string>): string[] {
  if (!(err instanceof JiraApiError) || err.status !== 400) return [];
  const said = err.errorMessages.join(" ");
  return asked.filter((k) => new RegExp(`'${k}'`).test(said));
}

export function reportOperations(
  client: Client,
  stores: Pick<JiraFacetStores, "read">,
): ReportOps {
  const { model, project } = client;
  const open = openClause(model.stateNames("blocked"));
  const ownKey = new RegExp(`^${project}-\\d+$`);

  function stateType(issue: JiraIssue): string {
    return model.read(issue).state.type;
  }

  /** When the issue was closed as `done`; `null` otherwise. */
  function completedAt(issue: JiraIssue): string | null {
    if (issue.status.category !== "done") return null;
    if (model.read(issue).canonical !== "done") return null;
    return issue.resolutionDate ?? issue.categoryChangedAt;
  }

  function canceledAt(issue: JiraIssue): string | null {
    if (issue.status.category !== "done") return null;
    const s = model.read(issue).canonical;
    if (s !== "canceled" && s !== "duplicate") return null;
    return issue.resolutionDate ?? issue.categoryChangedAt;
  }

  /** Latest immutable terminal transition timestamp, preferring the newer of statusCategoryChangedDate and resolutionDate. */
  function terminalAt(issue: JiraIssue): string | null {
    const type = stateType(issue);
    if (!CLOSED_STATE_TYPES.some((kind) => kind === type)) return null;
    const changed = issue.categoryChangedAt;
    const resolved = issue.resolutionDate;
    if (changed !== null && resolved !== null)
      return parseMs(changed) >= parseMs(resolved) ? changed : resolved;
    return changed ?? resolved;
  }

  function requireOwnKey(key: string): void {
    if (!ownKey.test(key))
      throw new TrackerRequestError(
        "invalid",
        `not an issue key of Jira project ${project}: ${key}`,
      );
  }

  /**
   * The issues of `keys`, by key, through `key in (...)` in batches. A key
   * JQL refuses as unknown is dropped and the batch asked again. An aborted
   * `signal` starts no further batch.
   */
  async function byKeys(
    keys: ReadonlyArray<string>,
    bound: boolean,
    signal?: AbortSignal,
  ): Promise<Map<string, JiraIssue>> {
    const out = new Map<string, JiraIssue>();
    const unique = [...new Set(keys)];
    for (let i = 0; i < unique.length; i += BATCH) {
      refuseStopped(signal);
      for (const issue of await batchByKeys(
        unique.slice(i, i + BATCH),
        bound,
        signal,
      ))
        out.set(issue.key, issue);
    }
    return out;
  }

  /** One batch of keys; each key JQL calls unknown is dropped and the rest asked again. */
  async function batchByKeys(
    keys: string[],
    bound: boolean,
    signal?: AbortSignal,
  ): Promise<JiraIssue[]> {
    let batch = keys;
    while (batch.length > 0) {
      refuseStopped(signal);
      const clause = `key in ${keyList(batch)}`;
      const jql = bound ? inProject(project, clause) : `${clause}${ORDER}`;
      const read = await client
        .search(jql, `issues ${batch.join(", ")}`, signal)
        .catch((err: unknown) => err);
      if (Array.isArray(read)) return read;
      const missing = missingKeys(read, batch);
      if (missing.length === 0) throw read;
      batch = batch.filter((k) => !missing.includes(k));
    }
    return [];
  }

  /** Facts of `issues`, each with its parent chain read in full. */
  async function facts(issues: JiraIssue[]): Promise<IssueFact[]> {
    const known = new Map(issues.map((i) => [i.key, i]));
    let frontier = issues;
    for (let depth = 0; depth < PARENT_DEPTH; depth++) {
      const wanted = frontier
        .map((i) => i.parent?.key)
        .filter((k): k is string => k !== undefined && !known.has(k));
      if (wanted.length === 0) break;
      const found = await byKeys(wanted, false);
      for (const [k, v] of found) known.set(k, v);
      frontier = [...found.values()];
    }
    return issues.map((issue) => {
      const ancestors: IssueFact["ancestors"] = [];
      let parent = issue.parent?.key;
      while (parent !== undefined) {
        if (ancestors.length === PARENT_DEPTH)
          throw new JiraApiError(
            `issue ${issue.key}: more than ${PARENT_DEPTH} ancestors, so its epic may lie beyond the read`,
          );
        const p = known.get(parent);
        if (p === undefined)
          throw new JiraApiError(
            `issue ${issue.key}: its ancestor ${parent} is not visible, so its chain would be partial`,
          );
        ancestors.push({
          id: p.key,
          labels: p.labels,
          nativeType: nativeTypeOf(p),
        });
        parent = p.parent?.key;
      }
      const term = terminalAt(issue);
      return {
        id: issue.key,
        title: issue.title,
        labels: issue.labels,
        createdAt: issue.createdAt,
        completedAt: completedAt(issue),
        ...(term === null ? {} : { terminalAt: term }),
        stateType: stateType(issue),
        description: issue.description,
        nativeType: nativeTypeOf(issue),
        ancestors,
      };
    });
  }

  /** Read child presence and open child presence in one search per batch. */
  async function childPresence(keys: string[], signal?: AbortSignal) {
    const all = new Set<string>();
    const opened = new Set<string>();
    for (let i = 0; i < keys.length; i += BATCH) {
      const batch = keys.slice(i, i + BATCH);
      const found = await searchPages(
        client.transport,
        `parent in ${keyList(batch)}${ORDER}`,
        ["parent", "status", "issuetype"],
        `children of ${batch.join(", ")}`,
        signal,
      );
      for (const child of found) {
        const fields = record(
          child.fields,
          `issue ${String(child.key)}.fields`,
        );
        if (fields.parent === null || typeof fields.parent !== "object")
          continue;
        const parent = String((fields.parent as Record<string, unknown>).key);
        all.add(parent);
        if (isOpenChild(fields, String(child.key))) opened.add(parent);
      }
    }
    return { all, opened };
  }

  /** Check a child against its own workflow. */
  function isOpenChild(fields: Record<string, unknown>, key: string): boolean {
    const status = record(fields.status, `issue ${key}.status`);
    const category = record(
      status.statusCategory,
      `issue ${key}.status.statusCategory`,
    );
    const issueType = record(fields.issuetype, `issue ${key}.issuetype`);
    if (
      typeof status.name !== "string" ||
      typeof category.key !== "string" ||
      typeof issueType.name !== "string"
    )
      throw new JiraApiError(
        `issue ${key}: its child state or issue type is unreadable`,
      );
    const read = model.read({
      status: { id: "", name: status.name, category: category.key },
      issueType: { name: issueType.name },
      resolution: null,
    });
    return !["completed", "canceled", "duplicate"].includes(read.state.type);
  }

  function poolOf(
    issue: JiraIssue,
    hasOpenChildren: boolean,
    hasChildren: boolean,
  ): CorePoolIssue {
    const { state } = model.read(issue);
    const term = terminalAt(issue);
    return {
      identifier: issue.key,
      nativeType: nativeTypeOf(issue),
      title: issue.title,
      url: issue.url,
      priority: model.priorityOf(issue.priority),
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      ...(term === null ? {} : { terminalAt: term }),
      state: { ...state, id: issue.status.id },
      assignee:
        issue.assignee === null
          ? null
          : {
              id: issue.assignee.accountId,
              name: issue.assignee.displayName,
            },
      labels: issue.labels,
      hasOpenChildren,
      ...(hasChildren ? { hasChildren: true } : {}),
      ...stores.read(issue),
      truncated: [],
    };
  }

  async function pools(
    issues: JiraIssue[],
    signal?: AbortSignal,
  ): Promise<CorePoolIssue[]> {
    const parents = await childPresence(
      issues.map((i) => i.key),
      signal,
    );
    return issues.map((issue) =>
      poolOf(issue, parents.opened.has(issue.key), parents.all.has(issue.key)),
    );
  }

  /**
   * Refuse a label no issue of the site carries: it would read as an empty
   * population. A field's value (`field_labels`) is not a Jira label, and
   * its field was resolved when the fields were read; the epic label read
   * with the epic's issue types needs no label on the site.
   */
  async function requireLabel(label: string): Promise<void> {
    if (fieldOfLabel(label, await client.fieldLabels()) !== null) return;
    if (epicTypesOfLabel(label, client.facets).length > 0) return;
    const values = await offsetPages(
      client.transport,
      { method: "GET", path: "label", query: { query: label } },
      {
        items: "values",
        idOf: () => undefined,
        where: `labels like '${label}'`,
        strings: true,
      },
    );
    if (!values.some((v) => v.name === label))
      throw new TrackerRequestError(
        "unresolved",
        `the configured label '${label}' is not a label of the Jira site; a name that resolves to nothing silently shrinks the population`,
      );
  }

  const label = async (l: string, signal?: AbortSignal) =>
    labelOrEpicType(l, await client.fieldLabels(signal), client.facets);

  /** The pool's issue-type clause, as a list to spread; empty when unscoped. */
  const scope = async (signal?: AbortSignal) => {
    const clause = await client.poolScope(signal);
    return clause === null ? [] : [clause];
  };

  /** This project's issues in one of `states`, narrowed by the clause `who` builds, inside the pool scope. */
  async function issuesInStates(
    states: ReadonlyArray<CanonicalState>,
    clauses: () => Promise<string[]>,
    where: string,
    signal?: AbortSignal,
    fields?: readonly string[],
  ): Promise<JiraIssue[]> {
    if (states.length === 0)
      throw new TrackerRequestError(
        "invalid",
        "a query of issues by state needs at least one state",
      );
    if (signal?.aborted === true) throw abortedError(signal);
    const names = [
      ...new Set(
        states
          .flatMap((s) => model.stateNames(s))
          .filter((n): n is string => n !== null),
      ),
    ];
    if (names.length === 0) return [];
    const read = await client.search(
      inProject(
        project,
        ...(await clauses()),
        `status in ${stringList(names)}`,
        ...(await scope(signal)),
      ),
      where,
      signal,
      fields,
    );
    const wanted = new Set<CanonicalState>(states);
    return read.filter((i) => {
      const s = model.read(i).canonical;
      return s !== null && wanted.has(s);
    });
  }

  async function inStates(
    states: ReadonlyArray<CanonicalState>,
    clauses: () => Promise<string[]>,
    where: string,
    signal?: AbortSignal,
  ): Promise<CorePoolIssue[]> {
    return pools(await issuesInStates(states, clauses, where, signal), signal);
  }

  /** Field-derived labels may have no exact JQL comparison. */
  async function readyClauses(
    query: PoolQuery,
    signal?: AbortSignal,
    warn?: (message: string) => void,
  ) {
    const fields = await client.fieldLabels(signal);
    const plain = (label: string) =>
      !fields.some((field) => fold(label).startsWith(fold(field.prefix)));
    const include = query.withSomeOf
      .filter((labels) => labels.length > 0 && labels.every(plain))
      .map((labels) => someLabel(labels));
    const exclude = (query.withNoneOf ?? []).filter(plain);
    const clauses = [
      ...include,
      ...(exclude.length > 0 ? [noLabel(exclude)] : []),
    ];
    const type = client.facets.type;
    const wanted = query.facets?.oneOf?.type;
    if (type.store !== "native" || wanted === undefined) return clauses;
    const selects = (value: string) =>
      wanted.some((name) => fold(name) === fold(value));
    const fallback = (type.fallback ?? []).flatMap(([value, labels]) =>
      selects(value) ? labels : [],
    );
    if (!fallback.every(plain)) return clauses;
    const known = await client.issueTypes(signal).catch((error: unknown) => {
      // A dispatcher can read issues without permission to create them.
      if (
        error instanceof JiraApiError &&
        (error.status === 403 || error.status === 404)
      ) {
        warn?.(
          `Jira create metadata could not be read (HTTP ${error.status}); native type selectors use a broader issue listing with local type resolution`,
        );
        return [];
      }
      throw error;
    });
    const names = (type.map?.names ?? []).flatMap(([value, aliases]) =>
      selects(value) ? aliases : [],
    );
    // Create metadata can omit a type. Keep the read broad if it cannot
    // account for every alias the facet would accept.
    if (
      names.some(
        (name) => !known.some((found) => fold(found.name) === fold(name)),
      )
    )
      return clauses;
    const ids = known
      .filter(({ name }) => {
        const value = type.map?.fromTracker(name) ?? null;
        return value !== null && selects(value);
      })
      .map(({ id, name }) => (/^\d+$/.test(id) ? id : quote(name)));
    const variants = [
      ...(ids.length > 0 ? [`issuetype in (${ids.join(", ")})`] : []),
      ...(fallback.length > 0 ? [someLabel(fallback)] : []),
    ];
    if (variants.length > 0) clauses.push(`(${variants.join(" OR ")})`);
    return clauses;
  }
  return {
    dispatchSource: dispatchSource(client, async (raw, children, signal) => {
      const issue = parseIssue(
        raw,
        client.site,
        await client.fieldLabels(signal),
        await client.facetFields(signal),
        DISPATCH_FIELDS,
      );
      return poolOf(
        issue,
        children.some(
          (child) =>
            !["completed", "canceled", "duplicate"].includes(
              model.read(stateInputOf(child)).state.type,
            ),
        ),
        children.length > 0,
      );
    }),
    async issuesByKeys(keys) {
      const own = keys.filter((k) => ownKey.test(k));
      const found = await byKeys(own, true);
      const out = new Map<string, IssueFact>();
      for (const f of await facts([...found.values()])) out.set(f.id, f);
      return out;
    },

    async issuesInWindow(query) {
      const zone =
        query.createdIn === undefined && query.completedIn === undefined
          ? null
          : await client.timeZone();
      const clauses: string[] =
        query.label === undefined
          ? await scope(query.signal)
          : [await label(query.label, query.signal)];
      if (query.createdIn !== undefined && zone !== null)
        clauses.push(widened("created", query.createdIn, zone));
      if (query.completedIn !== undefined && zone !== null)
        clauses.push(
          "statusCategory = Done",
          `(${widened("resolutiondate", query.completedIn, zone)} OR ${widened("statusCategoryChangedDate", query.completedIn, zone)})`,
        );
      const read = await client.search(
        inProject(project, ...clauses),
        `issues of ${project} in the window`,
        query.signal,
      );
      return facts(
        read.filter(
          (i) =>
            inWindow(i.createdAt, query.createdIn) &&
            inWindow(completedAt(i), query.completedIn),
        ),
      );
    },

    async startedIssueActivity(l, signal, childless) {
      const epics = await client.search(
        inProject(
          project,
          await label(l, signal),
          startedClause(model.stateNames("blocked")),
        ),
        `started issues labelled '${l}'`,
        signal,
      );
      const out: StartedIssueActivity[] = [];
      for (const epic of epics) {
        if (signal?.aborted === true)
          throw new JiraApiError("the collector deadline passed");
        if (stateType(epic) !== "started") continue;
        const kids = await childrenUnless(childless, () =>
          client.children(epic.key, false, signal),
        );
        out.push({
          epic: epic.key,
          startedAt: epic.categoryChangedAt ?? epic.updatedAt,
          project: epic.fixVersions[0] ?? null,
          assignee: epic.assignee?.displayName ?? null,
          labels: epic.labels,
          children: kids.map((k) => ({
            issue: k.key,
            updatedAt: k.updatedAt,
            stateType: stateType(k),
          })),
        });
      }
      return out;
    },

    async commentsContaining(query) {
      const zone = await client.timeZone();
      const issues = await client.search(
        inProject(
          project,
          await label(query.issueLabel),
          since("updated", query.createdIn.sinceMs, zone),
        ),
        `issues labelled '${query.issueLabel}' updated in the window`,
      );
      const out: FoundComment[] = [];
      for (const issue of issues)
        for (const c of await client.comments(issue.key))
          if (
            c.body.includes(query.text) &&
            inWindow(c.createdAt, query.createdIn)
          ) {
            const authority = await client.authorTrust(c.author);
            out.push({
              issue: issue.key,
              body: c.body,
              createdAt: c.createdAt,
              editedAt: c.editedAt,
              trusted: authority === true,
              ...(authority === null ? { unverifiedAuthority: true } : {}),
            });
          }
      return out;
    },

    async issueComments(key, signal) {
      requireOwnKey(key);
      const issue = await client.mustIssue(key, signal);
      const comments = [];
      for (const c of await client.comments(issue.key, signal)) {
        const authority = await client.authorTrust(c.author, signal);
        comments.push({
          id: c.id,
          body: c.body,
          createdAt: c.createdAt,
          trusted: authority === true,
          ...(authority === null ? { unverifiedAuthority: true } : {}),
          author: commentAuthor(c.author),
          url: commentUrl(client.site, issue.key, c.id),
          editedAt: c.editedAt,
        });
      }
      return { uuid: issue.id, comments };
    },

    async ledger(query, onPage) {
      await requireLabel(query.label);
      // The version must exist: a mistyped one would silently halve the union.
      if (query.project !== undefined) await client.version(query.project);
      const has = await label(query.label);
      const scope =
        query.project === undefined
          ? has
          : `(${has} OR fixVersion = ${quote(query.project)})`;
      const read = await client.search(
        inProject(project, scope),
        `the ledger of '${query.label}'`,
      );
      const out: LedgerIssue[] = [];
      for (const issue of read) {
        out.push({
          identifier: issue.key,
          createdAt: issue.createdAt,
          completedAt: completedAt(issue),
          canceledAt: canceledAt(issue),
          stateType: stateType(issue),
          priority: model.priorityOf(issue.priority),
          parent: issue.parent?.key ?? null,
          project: issue.fixVersions[0] ?? null,
          labels: issue.labels,
          truncated: [],
        });
        onPage?.(out.length);
      }
      return out;
    },

    async labelledIssues(l, signal, withDescription = false) {
      const read = await client.search(
        inProject(project, await label(l, signal)),
        `issues labelled '${l}'`,
        signal,
      );
      return read.map((issue): LabelledIssueState => {
        const base = {
          identifier: issue.key,
          stateType: stateType(issue),
          completedAt: completedAt(issue),
        };
        return withDescription
          ? { ...base, description: issue.description }
          : base;
      });
    },

    async openIssues(query) {
      checkPoolQuery(query);
      const none = query.withNoneOf ?? [];
      const fields = await client.fieldLabels();
      const read = await client.search(
        inProject(
          project,
          open,
          ...(await scope()),
          ...query.withSomeOf.map((l) => someLabel(l, fields)),
          ...(none.length === 0 ? [] : [noLabel(none, fields)]),
        ),
        `the pool of ${query.withSomeOf.map((l) => stringList(l)).join(" and ")}`,
      );
      return pools(
        read.filter(
          (issue) =>
            !["completed", "canceled", "duplicate"].includes(stateType(issue)),
        ),
      );
    },

    async openChildren(key) {
      requireOwnKey(key);
      return pools(await client.children(key, true));
    },

    async poolScopeCounts(signal) {
      await client.authenticate(signal);
      const clause = await client.poolScope(signal);
      // The two estimates share one controller, so a failure of either
      // cancels the other instead of leaving it running or retrying.
      const own = new AbortController();
      const forward = () => own.abort(signal?.reason);
      if (signal?.aborted === true) own.abort(signal.reason);
      else signal?.addEventListener("abort", forward, { once: true });
      // Jira's estimate of the open read's selection, one request per count:
      // paging the population itself costs a request per hundred issues.
      async function count(...clauses: string[]): Promise<number> {
        if (own.signal.aborted) throw abortedError(own.signal);
        try {
          return await client.approximateCount(
            projectFilter(project, open, ...clauses),
            `open issues of ${project}`,
            own.signal,
          );
        } catch (e) {
          if (!own.signal.aborted) own.abort(e);
          throw e;
        }
      }
      try {
        // The two estimates do not depend on each other, so a scoped read
        // starts both and they share one budget.
        const [total, pool] =
          clause === null
            ? await count().then((n) => [n, n] as const)
            : await Promise.all([count(), count(clause)]);
        return {
          project: total,
          pool,
          scoped: clause !== null,
          approximate: true,
        };
      } finally {
        signal?.removeEventListener("abort", forward);
      }
    },

    async openPopulation(signal) {
      return pools(
        (
          await client.search(
            inProject(project, open, ...(await scope(signal))),
            `open issues of ${project}`,
            signal,
          )
        ).filter(
          (issue) =>
            !["completed", "canceled", "duplicate"].includes(stateType(issue)),
        ),
        signal,
      );
    },

    async poolIssue(key, signal) {
      if (!KEY.test(key)) return null;
      const issue = await client.issue(key, signal);
      return issue === null
        ? null
        : ((await pools([issue], signal))[0] ?? null);
    },

    async epicOutlines(keys, options?: FacetReadOptions) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const epics = await byKeys(keys, false, signal);
      const out = new Map(
        [...epics].map(([key, epic]) => [
          key,
          { description: epic.description, children: [] as string[] },
        ]),
      );
      const found = [...epics.keys()];
      for (let i = 0; i < found.length; i += BATCH) {
        refuseStopped(signal);
        const parents = found.slice(i, i + BATCH);
        const where = `children of ${parents.join(", ")}`;
        // No project clause: an Epic's children may live in other projects.
        for (const child of await searchPages(
          client.transport,
          `parent in ${keyList(parents)}${ORDER}`,
          ["parent"],
          where,
          signal,
        )) {
          const parent = record(record(child.fields, where).parent, where).key;
          const epic = out.get(String(parent));
          if (epic === undefined)
            throw new JiraApiError(
              `${where}: ${String(child.key)} is a child of ${String(parent)}`,
            );
          epic.children.push(String(child.key));
        }
      }
      return out;
    },

    async relatedIssues(keys, options?: FacetReadOptions) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const types = await client.linkTypes(signal);
      const issues = await byKeys(keys, false, signal);
      const out = new Map<string, CoreRelatedIssue>();
      for (const read of await pools([...issues.values()], signal)) {
        const issue = issues.get(read.identifier) as JiraIssue;
        out.set(issue.key, { ...read, relations: relationsOf(issue, types) });
      }
      return out;
    },

    async assignedIssues(identity, states, signal) {
      return inStates(
        states,
        async () => [
          `assignee = ${quote(await client.accountId(identity, signal))}`,
        ],
        `issues assigned to ${identity}`,
        signal,
      );
    },

    async unassignedCount(states, signal) {
      return (
        await issuesInStates(
          states,
          async () => [`assignee is EMPTY AND ${open}`],
          `unassigned issue count of ${project}`,
          signal,
          ["status", "issuetype", "resolution", "created", "updated"],
        )
      ).length;
    },

    async unassignedIssues(states, signal, query, warn) {
      const warnings: string[] = [];
      const read = await inStates(
        states,
        async () => [
          `assignee is EMPTY AND ${open}`,
          ...(query === undefined
            ? []
            : await readyClauses(
                query,
                signal,
                warn ?? ((warning) => warnings.push(warning)),
              )),
        ],
        `unassigned issues of ${project}`,
        signal,
      );
      return read.map((issue) =>
        warnings.length === 0
          ? issue
          : {
              ...issue,
              readWarnings: [...(issue.readWarnings ?? []), ...warnings],
            },
      );
    },
  };
}
