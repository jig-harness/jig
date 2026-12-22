/**
 * The GitHub adapter's reads for the fleet metrics and the candidate pools.
 *
 * Every population is read from the repository's issue list, page by page,
 * and narrowed here: GitHub's issue search returns at most 1,000 matches and
 * lags behind writes, so a report built on it could be short without saying
 * so. A window narrows the read by last update, which any creation, close or
 * comment in the window moves past the window's start.
 *
 * When an epic started is not recorded on GitHub. The census reads it as the
 * time the issue's current started-state label was added (labels mode), or
 * the time its board item last changed (project mode), falling back to the
 * issue's last update: never earlier than the real start, so a stuck epic is
 * reported late rather than early.
 */

import { childrenUnless } from "../graphql.ts";
import type {
  CanonicalState,
  CommentFact,
  FoundComment,
  IssueFact,
  IssueRelation,
  LabelledIssueState,
  LedgerIssue,
  PoolQuery,
  StartedIssueActivity,
  WindowSpec,
} from "../../../../../../plugin/shared/tracker/port.ts";
import type {
  CorePoolIssue,
  CoreRelatedIssue,
  CoreTracker,
} from "../facets/tracker.ts";
import { TrackerRequestError } from "../../../../../../plugin/shared/tracker/port.ts";
import {
  readSignal,
  refuseStopped,
} from "../../../../../../plugin/shared/tracker/facets/bounds.ts";
import { checkPoolQuery, inWindow } from "../requests.ts";
import { epicTypesOfLabel } from "../../../../../../plugin/shared/tracker-labels.ts";
import type { Client, IssueListing } from "./client.ts";
import { dispatchSource } from "./dispatch-source.ts";
import { changeProbe } from "./dispatch-reads.ts";
import { issueNodes } from "./epic-reads.ts";
import { STATE_TYPES } from "../../../../../../plugin/shared/tracker/github/model.ts";
import {
  ancestorFields,
  completedAt,
  type GhIssue,
  nativeTypeOf,
  onePage,
  PAGE,
  parseAncestors,
  parseIssue,
  record,
  str,
  wholeLabels,
} from "./read.ts";
import { GitHubApiError } from "./transport.ts";
import type { CommentNode, ReadCommentsOptions } from "./comments.ts";
import { isoFromMs } from "../../../../../../plugin/shared/time.ts";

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
  | "facetReport"
  | "dispatchSource"
  | "changedSince"
  | "relatedIssues"
>;

/** What the reports borrow from the pickup operations. */
export interface Readers {
  comments(
    key: string,
    signal?: AbortSignal,
    options?: ReadCommentsOptions,
  ): Promise<{ id: string; comments: CommentNode[] }>;
  children(
    key: string,
    extra?: string,
    signal?: AbortSignal,
  ): Promise<Array<{ issue: GhIssue; raw: Record<string, unknown> }>>;
  /** An issue's relations read beside its own fields; `null` when they were not read whole. */
  relations: {
    fields: string;
    of(raw: Record<string, unknown>, issue: GhIssue): IssueRelation[] | null;
  };
}

/** Issues per request with their relations and comments: each holds up to about 1,000 objects. */
const RELATED_BATCH = 10;

/** Ancestors read past the attribution walk's depth, to detect a longer chain. */
const PARENT_DEPTH = 5;

/** Whether each sub-issue is open, for `hasOpenChildren`. */
const OPEN_CHILDREN = `subIssues(first: ${PAGE}) { pageInfo { hasNextPage } nodes { state } }`;

/** The canonical states that only a closed issue is in. */
const CLOSED_STATES: ReadonlySet<string> = new Set([
  "done",
  "canceled",
  "duplicate",
]);

/** Above this many alternative pushdowns, one broad listing is cheaper. */
const MAX_SELECTOR_REQUESTS = 4;

const LABELED_EVENTS = `timelineItems(itemTypes: [LABELED_EVENT], last: ${PAGE}) {
  nodes { ... on LabeledEvent { createdAt label { name } } }
}`;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function reportOperations(client: Client, readers: Readers): ReportOps {
  const { model, ctx, home } = client;
  const epic = client.facetSlots;
  const typedEpics = epic.epicTypes.length > 0;
  const ANCESTORS = ancestorFields(PARENT_DEPTH + 1, typedEpics);

  /**
   * The issues `listing` selects that carry `label`; for the epic label,
   * also those of the epic's issue types, each issue once.
   */
  async function labelled(
    label: string,
    listing: Omit<IssueListing, "labels" | "type">,
    extra = "",
    signal?: AbortSignal,
  ): Promise<Array<{ issue: GhIssue; raw: Record<string, unknown> }>> {
    const read = await client.list(
      { ...listing, labels: [label] },
      extra,
      signal,
    );
    const seen = new Set(read.map(({ issue }) => issue.key));
    for (const type of epicTypesOfLabel(label, epic))
      for (const found of await client.list(
        { ...listing, type },
        extra,
        signal,
      ))
        if (!seen.has(found.issue.key)) {
          seen.add(found.issue.key);
          read.push(found);
        }
    return read;
  }

  function fact(issue: GhIssue, raw: Record<string, unknown>): IssueFact {
    const ancestors = parseAncestors(raw, ctx, model, `issue ${issue.key}`);
    if (ancestors.length > PARENT_DEPTH)
      throw new GitHubApiError(
        `issue ${issue.key}: more than ${PARENT_DEPTH} ancestors, so its epic may lie beyond the read`,
      );
    const labels = wholeLabels(issue);
    const state = model.stateOf({ ...issue, labels });
    const term = CLOSED_STATES.has(state) ? issue.closedAt : null;
    return {
      id: issue.key,
      title: issue.title,
      labels: model.visibleLabels(labels),
      createdAt: issue.createdAt,
      completedAt: completedAt(issue, model),
      ...(term === null ? {} : { terminalAt: term }),
      stateType: STATE_TYPES[state],
      description: issue.body,
      nativeType: typedEpics
        ? nativeTypeOf(raw.issueType, `issue ${issue.key}`)
        : null,
      ancestors,
    };
  }

  async function pool(
    issue: GhIssue,
    raw: Record<string, unknown>,
    signal?: AbortSignal,
    verifySize?: true,
  ): Promise<CorePoolIssue> {
    const labels = wholeLabels(issue);
    const state = model.stateOf({ ...issue, labels });
    const term = CLOSED_STATES.has(state) ? issue.closedAt : null;
    const kids = onePage(raw.subIssues, `issue ${issue.key}.subIssues`);
    const assigneeCount = record(raw.assignees, "issue assignees").totalCount;
    return {
      identifier: issue.key,
      title: issue.title,
      url: issue.url,
      ...(await client.facets.read(issue, raw, labels, signal, verifySize)),
      hiddenLabels: labels.filter(model.isReserved),
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt,
      ...(term === null ? {} : { terminalAt: term }),
      // The state's id is its canonical key: GitHub has no state objects,
      // and a claim re-check compares ids.
      state: {
        id: state,
        name: model.stateName(state) ?? "",
        type: STATE_TYPES[state],
      },
      assignee:
        issue.assignee === null
          ? null
          : { id: issue.assignee.id, name: issue.assignee.login },
      ...(typeof assigneeCount === "number" ? { assigneeCount } : {}),
      labels: model.visibleLabels(labels),
      ...(kids.length > 0 ? { hasChildren: true } : {}),
      hasOpenChildren: kids.some(
        (k) => record(k, "sub-issue").state === "OPEN",
      ),
      truncated: [],
    };
  }

  /** Each read issue in pool form, one at a time: a facet may need a read of its own. */
  async function pools(
    read: Array<{ issue: GhIssue; raw: Record<string, unknown> }>,
    signal?: AbortSignal,
  ): Promise<CorePoolIssue[]> {
    const out: CorePoolIssue[] = [];
    for (const { issue, raw } of read) out.push(await pool(issue, raw, signal));
    return out;
  }

  /**
   * Refuses a label the home repository does not have; the epic label read
   * with the epic's issue types needs none, but each type must be one of the
   * repository's.
   */
  async function requireLabel(label: string): Promise<void> {
    const types = epicTypesOfLabel(label, epic);
    if (types.length > 0) return requireTypes(types);
    const labels = await client.repoLabels();
    if (!labels.some((l) => same(l.name, label)))
      throw new TrackerRequestError(
        "unresolved",
        `the configured label '${label}' is not a label of ${home.owner}/${home.name}; a name that resolves to nothing silently shrinks the population`,
      );
  }

  /** Refuses an epic type the home repository does not have. */
  async function requireTypes(types: ReadonlyArray<string>): Promise<void> {
    const have = await client.facets.issueTypes();
    const lacking = types.filter((t) => !have.some((h) => same(h, t.trim())));
    if (lacking.length > 0)
      throw new TrackerRequestError(
        "unresolved",
        `issue_tracker.labels.epic_types names ${lacking.map((t) => `'${t}'`).join(", ")}, which is no issue type of ${home.owner}/${home.name}; a name that resolves to nothing silently shrinks the population`,
      );
  }

  /** When an open started issue started, by the rule in this file's header. */
  function startedAt(issue: GhIssue, raw: Record<string, unknown>): string {
    if (ctx.board !== null)
      return issue.boardItem?.updatedAt ?? issue.updatedAt;
    const label = model.stateLabel(
      model.stateOf(issue) as "in_progress" | "in_review" | "ops_pending",
    );
    return (
      (label === null ? null : labelledAt(raw, issue.key, label)) ??
      issue.updatedAt
    );
  }

  /** When `label` was last added, among the issue's latest label events. */
  function labelledAt(
    raw: Record<string, unknown>,
    key: string,
    label: string,
  ): string | null {
    const where = `issue ${key} label event`;
    const events = record(raw.timelineItems, `issue ${key}.timelineItems`);
    const nodes = Array.isArray(events.nodes) ? events.nodes : [];
    const added = nodes
      .map((e) => record(e, where))
      .filter((ev) => {
        const name = record(ev.label, `${where}.label`).name;
        return typeof name === "string" && same(name, label);
      });
    const last = added.at(-1);
    return last === undefined
      ? null
      : str(last.createdAt, `${where}.createdAt`);
  }

  async function ledgerEntry(
    issue: GhIssue,
    raw: Record<string, unknown>,
  ): Promise<LedgerIssue> {
    const state = model.stateOf(issue);
    const abandoned = state === "canceled" || state === "duplicate";
    return {
      identifier: issue.key,
      createdAt: issue.createdAt,
      completedAt: completedAt(issue, model),
      canceledAt: abandoned ? issue.closedAt : null,
      stateType: STATE_TYPES[state],
      priority: (await client.facets.read(issue, raw, issue.labels)).priority,
      parent: issue.parent?.key ?? null,
      project: issue.milestone,
      labels: model.visibleLabels(issue.labels),
      truncated: issue.labelsTruncated ? ["labels"] : [],
    };
  }

  /** Alternative listings that each implement one necessary selector group. */
  function selectorGroups(selectors?: PoolQuery): IssueListing[][] {
    const groups: IssueListing[][] = (selectors?.withSomeOf ?? []).map(
      (labels) => labels.map((label) => ({ labels: [label] })),
    );
    const types = selectors?.facets?.oneOf?.type;
    if (client.facetSlots.type.store === "native" && types !== undefined)
      groups.push(
        (client.facetSlots.type.map?.names ?? []).flatMap(([value, names]) =>
          types.some((type) => same(type, value))
            ? names.map((type) => ({ type }))
            : [],
        ),
      );
    return groups;
  }

  /** The union of the cheapest selector group's listings, deduplicated by issue. */
  async function selectedIssues(
    filter: IssueListing,
    selectors: PoolQuery | undefined,
    signal?: AbortSignal,
  ) {
    // Each group is necessary and GitHub's issue listing has no OR filter.
    // Beyond the cap, one broad listing avoids repeating every page per label.
    const fewest =
      selectorGroups(selectors).sort((a, b) => a.length - b.length)[0] ?? [];
    const narrow =
      fewest.length === 0 || fewest.length > MAX_SELECTOR_REQUESTS
        ? [{}]
        : fewest;
    const byKey = new Map<
      string,
      Awaited<ReturnType<Client["list"]>>[number]
    >();
    for (const selector of narrow)
      for (const found of await client.list(
        { ...filter, ...selector },
        OPEN_CHILDREN,
        signal,
      ))
        byKey.set(found.issue.key, found);
    return [...byKey.values()];
  }

  /**
   * The issues in one of `states`, narrowed by `listing`. The state is a
   * label or a board column, so it is applied locally; the listing is
   * open-only unless a closed state is asked for.
   */
  async function inStates(
    states: ReadonlyArray<CanonicalState>,
    listing: { assignee?: string; openOnly?: true },
    signal?: AbortSignal,
    selectors?: PoolQuery,
  ): Promise<CorePoolIssue[]> {
    if (states.length === 0)
      throw new TrackerRequestError(
        "invalid",
        "a query of issues by state needs at least one state",
      );
    const { openOnly, ...query } = listing;
    const closed =
      openOnly !== true && states.some((s) => CLOSED_STATES.has(s));
    const open = openOnly === true || states.some((s) => !CLOSED_STATES.has(s));
    const filter: IssueListing = {
      states: [
        ...(open ? ["OPEN" as const] : []),
        ...(closed ? ["CLOSED" as const] : []),
      ],
      ...query,
      ...(openOnly === true ? { assignee: null } : {}),
    };
    const found = await selectedIssues(filter, selectors, signal);
    return pools(
      found.filter(
        ({ issue }) =>
          (openOnly !== true || issue.open) &&
          (openOnly !== true || issue.assignee === null) &&
          states.includes(
            model.stateOf({ ...issue, labels: wholeLabels(issue) }),
          ),
      ),
      signal,
    );
  }

  return {
    changedSince: changeProbe(client),
    dispatchSource: dispatchSource(client, (raw, signal) =>
      pool(parseIssue(raw, ctx), raw, signal),
    ),
    async issuesByKeys(keys) {
      const out = new Map<string, IssueFact>();
      const numbers = [
        ...new Set(
          keys.flatMap((k) => {
            const m = /^#([1-9]\d*)$/.exec(k);
            return m === null ? [] : [Number(m[1])];
          }),
        ),
      ];
      for (let i = 0; i < numbers.length; i += 50) {
        const batch = numbers.slice(i, i + 50);
        const query = `query TrackerIssuesByNumber($owner: String!, $name: String!) {
          repository(owner: $owner, name: $name) {
            ${batch.map((n) => `i${n}: issue(number: ${n}) { ${client.fields} ${ANCESTORS} }`).join("\n")}
          }
        }`;
        let data: unknown;
        try {
          data = await client.transport(
            query,
            {
              owner: home.owner,
              name: home.name,
            },
            undefined,
            true,
          );
        } catch (err) {
          // A number that is no issue (absent, or a pull request) is absent
          // from the answer; GitHub reports it beside the issues it found.
          if (
            !(
              err instanceof GitHubApiError &&
              err.notFound &&
              err.data !== null
            )
          )
            throw err;
          data = err.data;
        }
        const repo = record(record(data, "data").repository, "repository");
        for (const n of batch) {
          const raw = repo[`i${n}`];
          if (raw === null || raw === undefined) continue;
          const node = record(raw, `issue #${n}`);
          const f = fact(parseIssue(node, ctx), node);
          out.set(f.id, f);
        }
      }
      return out;
    },

    async issuesInWindow(query) {
      const starts = [query.createdIn, query.completedIn]
        .filter((w): w is WindowSpec => w !== undefined)
        .map((w) => w.sinceMs);
      const listing = {
        ...(starts.length === 0
          ? {}
          : { since: isoFromMs(Math.min(...starts)) }),
        ...(query.completedIn === undefined
          ? {}
          : { states: ["CLOSED" as const] }),
      };
      const read =
        query.label === undefined
          ? await client.list(listing, ANCESTORS, query.signal)
          : await labelled(query.label, listing, ANCESTORS, query.signal);
      return read
        .filter(
          ({ issue }) =>
            inWindow(issue.createdAt, query.createdIn) &&
            inWindow(completedAt(issue, model), query.completedIn),
        )
        .map(({ issue, raw }) => fact(issue, raw));
    },

    async startedIssueActivity(label, signal, childless) {
      const epics = await labelled(
        label,
        { states: ["OPEN"] },
        ctx.board === null ? LABELED_EVENTS : "",
        signal,
      );
      const out: StartedIssueActivity[] = [];
      for (const { issue, raw } of epics) {
        if (signal?.aborted === true)
          throw new GitHubApiError("the collector deadline passed");
        const labels = wholeLabels(issue);
        if (STATE_TYPES[model.stateOf({ ...issue, labels })] !== "started")
          continue;
        const kids = await childrenUnless(childless, () =>
          readers.children(issue.key, "", signal),
        );
        out.push({
          epic: issue.key,
          startedAt: startedAt(issue, raw),
          project: issue.milestone,
          assignee: issue.assignee?.login ?? null,
          labels: model.visibleLabels(labels),
          children: kids.map(({ issue: k }) => ({
            issue: k.key,
            updatedAt: k.updatedAt,
            stateType:
              STATE_TYPES[model.stateOf({ ...k, labels: wholeLabels(k) })],
          })),
        });
      }
      return out;
    },

    async commentsContaining(query) {
      const issues = await labelled(query.issueLabel, {
        since: isoFromMs(query.createdIn.sinceMs),
      });
      const matches = (c: CommentNode) =>
        c.body.includes(query.text) && inWindow(c.createdAt, query.createdIn);
      const out: FoundComment[] = [];
      for (const { issue } of issues)
        for (const c of (
          await readers.comments(issue.key, undefined, { verify: matches })
        ).comments)
          if (matches(c)) out.push({ issue: issue.key, ...c });
      return out;
    },

    async issueComments(key, signal) {
      if (!/^#[1-9]\d*$/.test(key))
        throw new TrackerRequestError(
          "invalid",
          `not an issue key of ${home.owner}/${home.name}: ${key}`,
        );
      const { id, comments } = await readers.comments(key, signal, {
        verify: () => true,
      });
      return {
        uuid: id,
        comments: comments.map((c): CommentFact => ({ ...c })),
      };
    },

    async ledger(query, onPage) {
      await requireLabel(query.label);
      const milestone =
        query.project === undefined
          ? null
          : await client.milestone(query.project);
      const read = [
        ...(await labelled(query.label, {})),
        ...(milestone === null
          ? []
          : await client.list({ milestoneNumber: String(milestone.number) })),
      ];
      const byKey = new Map<string, LedgerIssue>();
      for (const { issue, raw } of read) {
        if (byKey.has(issue.key)) continue;
        byKey.set(issue.key, await ledgerEntry(issue, raw));
        onPage?.(byKey.size);
      }
      return [...byKey.values()];
    },

    async labelledIssues(label, signal, withDescription = false) {
      const read = await labelled(label, {}, "", signal);
      return read.map(({ issue }): LabelledIssueState => {
        const base = {
          identifier: issue.key,
          stateType:
            STATE_TYPES[
              model.stateOf({ ...issue, labels: wholeLabels(issue) })
            ],
          completedAt: completedAt(issue, model),
        };
        return withDescription ? { ...base, description: issue.body } : base;
      });
    },

    async openIssues(query) {
      checkPoolQuery(query);
      // GitHub's label filter requires every listed label, so each
      // alternative of the first group is read on its own and the union is
      // deduplicated; every group is then applied locally.
      const byKey = new Map<
        string,
        Awaited<ReturnType<typeof client.list>>[number]
      >();
      for (const label of query.withSomeOf[0] as string[])
        for (const found of await client.list(
          { states: ["OPEN"], labels: [label] },
          OPEN_CHILDREN,
        ))
          if (!byKey.has(found.issue.key)) byKey.set(found.issue.key, found);
      return pools(
        [...byKey.values()].filter(({ issue }) => {
          const labels = wholeLabels(issue);
          const has = (l: string) => labels.some((x) => same(x, l));
          return (
            query.withSomeOf.every((list) => list.some(has)) &&
            !(query.withNoneOf ?? []).some(has)
          );
        }),
      );
    },

    async openChildren(key) {
      if (!/^#[1-9]\d*$/.test(key))
        throw new TrackerRequestError(
          "invalid",
          `not an issue key of ${home.owner}/${home.name}: ${key}`,
        );
      return pools(
        (await readers.children(key, OPEN_CHILDREN)).filter(
          ({ issue }) =>
            issue.open &&
            same(issue.ref.owner, home.owner) &&
            same(issue.ref.name, home.name),
        ),
      );
    },

    async poolIssue(key, signal, verifySize) {
      const found = await client.issue(client.ref(key), OPEN_CHILDREN, signal);
      return found === null
        ? null
        : pool(found.issue, found.raw, signal, verifySize);
    },

    async relatedIssues(keys, options) {
      const signal = readSignal(options);
      refuseStopped(signal);
      const nodes = await issueNodes(
        client,
        keys,
        {
          name: "TrackerRelatedIssues",
          selection: `${client.fields} ${OPEN_CHILDREN} ${readers.relations.fields}`,
          cap: RELATED_BATCH,
        },
        signal,
      );
      const out = new Map<string, CoreRelatedIssue>();
      for (const [key, raw] of nodes) {
        const issue = parseIssue(raw, ctx);
        const relations = readers.relations.of(raw, issue);
        if (relations !== null)
          out.set(key, { ...(await pool(issue, raw, signal)), relations });
      }
      return out;
    },

    async openPopulation(signal) {
      const read = await client.list(
        { states: ["OPEN"] },
        OPEN_CHILDREN,
        signal,
      );
      const out: CorePoolIssue[] = [];
      for (const { issue, raw } of read)
        out.push(await pool(issue, raw, signal));
      return out;
    },

    facetReport: (options) => client.facets.report(options),

    async assignedIssues(identity, states, signal) {
      return inStates(states, { assignee: identity }, signal);
    },

    unassignedCount: (states, signal) => client.countUnassigned(states, signal),

    unassignedIssues: (states, signal, query) =>
      inStates(states, { openOnly: true }, signal, query),
  };
}
