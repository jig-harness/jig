/**
 * The Jira Cloud adapter of the tracker port (`port.ts`).
 *
 * It works on the issues of one Jira project (`issue_tracker.team`, the
 * project key), whose keys are `<KEY>-<n>`, through Jira's REST API version
 * 3 (`transport.ts`). How the port's vocabulary maps onto Jira:
 *
 * - workflow states: `model.ts` (status names, categories and resolutions);
 *   a transition is one hop, the one transition out of the current status
 *   whose target status has the state's name: the full workflow is readable
 *   only with administration rights, so no path is searched for;
 * - priority: the priority's name (`issue_tracker.jira.priorities`), or
 *   labels where `issue_tracker.facets.priority` names that store; type: the
 *   issue type, a custom field or labels, and size a custom field or labels,
 *   as `issue_tracker.facets` names them (`facets.ts`, `../facets/`); a
 *   project: the first fix version; the native type: the issue type's name;
 * - parent and children: the `parent` field, for sub-tasks and an Epic's
 *   issues alike;
 * - relations: issue links of the configured types
 *   (`issue_tracker.jira.link_types`), several per relation where it lists
 *   them, an inverted type read the other way round; a new link takes the
 *   first; other link types are ignored;
 * - descriptions and comments: Markdown converted to and from ADF (`adf.ts`);
 * - labels: Jira labels, free text shared across the site, written as given
 *   when well-formed, and the values of the fields `field_labels` names,
 *   each behind its prefix, which are read and queried but written only as
 *   the facet such a field keeps;
 * - a trusted comment: one whose author is a licensed, non-guest Atlassian
 *   account that can be assigned issues in the project.
 *
 * The reports and candidate pools are in `reports.ts`, limited to
 * `issue_tracker.jira.pool_issue_types` where it is set; `assignedBy` in
 * `assigner.ts`.
 */

import { jiraAttachments } from "./attachments.ts";
import type {
  CanonicalState,
  IssueComment,
  IssuePatch,
  IssueRelation,
  IssueSummary,
  PendingParent,
  RelationType,
  Tracker,
  UnrelateType,
} from "../../../../../../plugin/shared/tracker/port.ts";
import {
  CLOSED_STATE_TYPES,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { TrackerConfigError } from "../../../../../../plugin/shared/tracker/config-error.ts";
import { type CoreTracker, withFacets } from "../facets/tracker.ts";
import {
  checkPatch,
  checkPriority,
  checkRelation,
  checkSearchText,
  checkUnrelation,
  refuseSameIssue,
  requireTitle,
} from "../requests.ts";
import { markdownToAdf } from "./adf.ts";
import { commentAssociation, commentAuthor } from "./comments.ts";
import { assignerOperations } from "./assigner.ts";
import { stateChangeOperations } from "./state-change.ts";
import {
  type BlockedField,
  blockedFieldValue,
  blockedFieldsBody,
  sentWithMove,
  splitForScreen,
} from "./blocked-fields.ts";
import { claimOperations } from "./claim.ts";
import type { Client, IssueTypeMeta, RelationLink } from "./client.ts";
import { jiraFacetStores } from "./facets.ts";
import { fieldLabelProblems } from "./field-labels.ts";
import { type JiraIssue, record, stateInputOf, str } from "./read.ts";
import { fieldOfLabel, inProject, openClause, quote } from "./jql.ts";
import { isResolvedState } from "./model.ts";
import { reportOperations } from "./reports.ts";
import { relationOfLink, relationsOf } from "./relations.ts";
import { offsetPages } from "./offset-pages.ts";
import { JiraApiError } from "./transport.ts";

/** A label Jira accepts: no whitespace, at most 255 characters. */
const LABEL = /^\S{1,255}$/;

/** Label names per page of `GET label`: Jira's own default for it. */
const LABEL_PAGE = 1000;

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Refuse a label Jira would reject or split. */
function checkLabels(labels: ReadonlyArray<string>): void {
  const bad = labels.filter((l) => !LABEL.test(l));
  if (bad.length > 0)
    throw new TrackerRequestError(
      "invalid",
      `Jira labels have no whitespace and at most 255 characters: ${bad.map((l) => JSON.stringify(l)).join(", ")}`,
    );
}

function summaryOf(issue: JiraIssue, client: Client): IssueSummary {
  return {
    identifier: issue.key,
    title: issue.title,
    state: client.model.read(issue).state,
    nativeType: issue.issueType?.name ?? null,
    labels: issue.labels,
  };
}

/** A parent's level in the project's hierarchy: -1 a sub-task, 0 standard, 1+ an Epic. */
function levelOf(parent: JiraIssue, types: IssueTypeMeta[]): number {
  const own = parent.issueType;
  if (own === null) return 0;
  const found = types.find((t) => same(t.name, own.name));
  const meta = found?.levelKnown === false ? own : (found ?? own);
  return meta.subtask ? -1 : meta.level;
}

/** The level a type has as a parent: -1 where it takes no children, else its hierarchy level. */
const parentLevel = (t: IssueTypeMeta) => (t.subtask ? -1 : t.level);

/** A child's parent, filed or pending, as its placement reads it. */
interface ParentRef {
  /** `ENG-2`, or `the pending parent`. */
  name: string;
  /** A further way out that a refusal names for this parent, or nothing. */
  remedy: string;
  level: number;
  issueType: string | null;
}

/**
 * The issue type a child gets under a parent of this level: the sub-task type
 * under a standard parent, `issue_type` under a higher one, and never a type
 * that is not below the parent, which Jira rejects.
 */
function childTypeUnder(
  parent: ParentRef,
  types: IssueTypeMeta[],
  settings: { issueType: string; subtaskType: string | null },
  project: string,
): string {
  if (parent.level < 0)
    throw new TrackerRequestError(
      "refused",
      `${parent.name} is a sub-task, and Jira gives a sub-task no children`,
    );
  if (parent.level === 0) {
    const configured = settings.subtaskType;
    if (configured === null) return onlySubtaskType(types, project);
    const found = types.find((t) => same(t.name, configured));
    if (found === undefined)
      throw new TrackerConfigError(
        "issue_tracker.jira.subtask_type",
        `issue_tracker.jira.subtask_type names '${configured}', which is no issue type of ${project}`,
      );
    if (!found.subtask)
      throw new TrackerConfigError(
        "issue_tracker.jira.subtask_type",
        `issue_tracker.jira.subtask_type names '${configured}', which is not a sub-task issue type of ${project}; name a sub-task issue type, or remove the setting to use the project's one sub-task type`,
      );
    return found.name;
  }
  const child = types.find((t) => same(t.name, settings.issueType));
  const sameType =
    parent.issueType !== null && same(parent.issueType, settings.issueType);
  if (
    sameType ||
    (child?.levelKnown === true && parentLevel(child) >= parent.level)
  )
    throw new TrackerRequestError(
      "refused",
      `${parent.name}${parent.issueType === null ? "" : ` (${parent.issueType})`} takes only a child of a lower level, and its child's issue type is ${settings.issueType} (issue_tracker.jira.issue_type); name a lower issue type in issue_tracker.jira.issue_type, or file the child without the parent${parent.remedy}`,
    );
  return settings.issueType;
}

/** The project's one sub-task type; none or several is a setting to make. */
function onlySubtaskType(types: IssueTypeMeta[], project: string): string {
  const subtasks = types.filter((t) => t.subtask).map((t) => t.name);
  if (subtasks.length !== 1)
    throw new TrackerConfigError(
      "issue_tracker.jira.subtask_type",
      `project ${project} has ${subtasks.length} sub-task issue types (${subtasks.join(", ") || "none"}); name the one to use in issue_tracker.jira.subtask_type`,
    );
  return subtasks[0] as string;
}

interface Transition {
  id: string;
  name: string;
  to: string;
  /** The transition's screen has a resolution field. */
  resolution: boolean;
  /** The ids of the fields the transition's screen carries. */
  screen: string[];
}

function transitionOf(v: unknown, where: string): Transition {
  const r = record(v, where);
  const fields = r.fields;
  const screen =
    fields !== null && typeof fields === "object" ? Object.keys(fields) : [];
  return {
    id: str(r.id, `${where}.id`),
    name: str(r.name, `${where}.name`),
    to: str(record(r.to, `${where}.to`).name, `${where}.to.name`),
    resolution: screen.includes("resolution"),
    screen,
  };
}

/** The one transition to `target`, or a refusal naming those available. */
function onlyTransition(
  all: Transition[],
  issue: JiraIssue,
  target: string,
  state: CanonicalState,
): Transition {
  const matches = all.filter((t) => same(t.to, target));
  if (matches.length === 1) return matches[0] as Transition;
  const available = all.map((t) => `${t.name} → ${t.to}`).join(", ") || "none";
  throw new TrackerRequestError(
    "unresolved",
    `${issue.key} is in '${issue.status.name}', and ${matches.length} transitions from there lead to '${target}' (issue_tracker.states.${state}), expected exactly 1; available: ${available}`,
  );
}

export function jiraTracker(client: Client): Tracker {
  const { model, project, settings, transport } = client;
  const stores = jiraFacetStores(client);
  const path = (key: string) => `issue/${encodeURIComponent(key)}`;

  /** The issue type of a new issue under `parent` (or none). */
  async function issueTypeUnder(parent: JiraIssue | null): Promise<string> {
    if (parent === null) return settings.issueType;
    const types = await client.issueTypes();
    return childTypeUnder(
      {
        name: parent.key,
        remedy: "",
        level: levelOf(parent, types),
        issueType: parent.issueType?.name ?? null,
      },
      types,
      settings,
      project,
    );
  }

  /** The issue type a pending parent will be filed as. */
  async function pendingType(pending: PendingParent): Promise<IssueTypeMeta> {
    if (pending === true) {
      const fallback = await stores.rootType();
      // A type value is kept only as a standard issue type, so every type
      // places alike beside a standard fallback, and not beside another.
      if (stores.keepsTypeNatively && parentLevel(fallback) !== 0)
        throw new TrackerRequestError(
          "unresolved",
          `the pending parent's issue type depends on its type; give it as "parentPending": {"type": "<the parent's type>"}`,
        );
      // `true` says nothing of the pending parent's own parent: under a
      // standard issue it would be a sub-task, which takes no children.
      if (fallback.levelKnown && parentLevel(fallback) === 0)
        throw new TrackerRequestError(
          "unresolved",
          `"parentPending": true does not say whether the pending parent itself has a parent, and under a standard issue it would be a sub-task with no children; give it as "parentPending": {"type": "<the parent's type>"}, with "parent": "<its parent's key>" when it has one`,
        );
      return fallback;
    }
    if (pending.parent === undefined) return stores.rootType(pending.type);
    const name = await issueTypeUnder(await client.mustIssue(pending.parent));
    const found = (await client.issueTypes()).find((t) => same(t.name, name));
    if (found === undefined)
      throw new TrackerRequestError(
        "unresolved",
        `the pending parent would be filed as '${name}', which is no issue type of ${project}`,
      );
    return found;
  }

  /** A draft's parent as it will be once filed. */
  async function pendingParent(pending: PendingParent): Promise<ParentRef> {
    const type = await pendingType(pending);
    if (!type.levelKnown)
      throw new TrackerRequestError(
        "unresolved",
        `the pending parent's issue type '${type.name}' has no hierarchy level in the create metadata of ${project}, so whether it can take a child cannot be told; file the parent first and give its key as parent`,
      );
    const typeDecides =
      stores.keepsTypeNatively &&
      (pending === true || pending.parent === undefined);
    return {
      name: "the pending parent",
      remedy: typeDecides
        ? ", or give the parent a type kept as a standard issue type"
        : "",
      level: parentLevel(type),
      issueType: type.name,
    };
  }

  async function priorityField(
    priority: number,
    signal?: AbortSignal,
  ): Promise<{ id: string } | null> {
    const name = model.priorityName(priority);
    return name === null ? null : { id: await client.priority(name, signal) };
  }

  async function relations(key: string): Promise<IssueRelation[]> {
    const issue = await client.mustIssue(key);
    const types = await client.linkTypes();
    return relationsOf(issue, types);
  }

  /** The fields a patch sets, each name resolved first. */
  async function patchFields(
    patch: IssuePatch,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const fields: Record<string, unknown> = {};
    if (patch.title !== undefined) fields.summary = patch.title;
    if (patch.description !== undefined)
      fields.description = markdownToAdf(patch.description);
    if (patch.priority !== undefined)
      fields.priority = await priorityField(patch.priority, signal);
    if (patch.project !== undefined)
      fields.fixVersions = [
        { id: await client.version(patch.project, signal) },
      ];
    if (patch.parent !== undefined)
      fields.parent =
        patch.parent === null
          ? null
          : { key: (await client.mustIssue(patch.parent, signal)).key };
    return fields;
  }

  async function transitionsOf(
    key: string,
    signal?: AbortSignal,
  ): Promise<Transition[]> {
    const raw = record(
      await transport(
        {
          method: "GET",
          path: `${path(key)}/transitions`,
          query: { expand: "transitions.fields" },
        },
        signal,
      ),
      `transitions of ${key}`,
    );
    if (!Array.isArray(raw.transitions))
      throw new JiraApiError(`transitions of ${key}: list missing`);
    return raw.transitions.map((t, i) =>
      transitionOf(t, `transitions of ${key}[${i}]`),
    );
  }
  /** The one transition to `state`; `null` when the issue is already there or its workflow has no such state. */
  async function planMove(
    key: string,
    state: CanonicalState,
    signal?: AbortSignal,
  ): Promise<{ issue: JiraIssue; chosen: Transition } | null> {
    const issue = await client.mustIssue(key, signal);
    const target = model.stateName(state, issue.issueType?.name ?? null);
    if (target === null) {
      console.error(
        `${issue.key}: skipped ${state}; its workflow has no configured state`,
      );
      return null;
    }
    const already =
      same(issue.status.name, target) &&
      (!isResolvedState(state) || model.read(issue).canonical === state);
    if (already) return null;
    const all = await transitionsOf(issue.key, signal);
    return { issue, chosen: onlyTransition(all, issue, target, state) };
  }

  /** Take `chosen`, sending `fields` with it, and the configured resolution where its screen has one. */
  async function sendMove(
    issue: JiraIssue,
    chosen: Transition,
    state: CanonicalState,
    fields: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<void> {
    const sent =
      isResolvedState(state) && chosen.resolution
        ? { ...fields, resolution: { name: model.resolutionOf(state) } }
        : fields;
    await transport(
      {
        method: "POST",
        path: `${path(issue.key)}/transitions`,
        body: {
          transition: { id: chosen.id },
          ...(Object.keys(sent).length > 0 ? { fields: sent } : {}),
        },
      },
      signal,
    );
    if (isResolvedState(state) && !chosen.resolution) {
      const after = await client.mustIssue(issue.key, signal);
      if (model.read(after).canonical !== state)
        throw new JiraApiError(
          `${issue.key} entered ${after.status.name}, which its transition cannot record as ${state}: the transition has no resolution field`,
        );
    }
  }

  /** The configured blocked fields, resolved; an aborted `signal` ends the wait. */
  async function blockedFieldsUntil(
    signal?: AbortSignal,
  ): Promise<BlockedField[]> {
    signal?.throwIfAborted();
    const discovery = client.blockedFields();
    if (signal === undefined) return discovery;
    let onAbort: (() => void) | undefined;
    return Promise.race([
      discovery,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]).finally(() => {
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    });
  }

  /**
   * Refuse a label that is a field's value: the adapter writes such a field
   * only as the facet it keeps, and reads the others but never writes them.
   */
  async function refuseFieldLabels(
    labels: ReadonlyArray<string>,
    signal?: AbortSignal,
  ) {
    const fields = await client.fieldLabels(signal);
    for (const l of labels) {
      const found = fieldOfLabel(l, fields);
      if (found === null) continue;
      const facet = (await client.facetFields(signal)).find(
        (f) => f.id === found.field.id,
      )?.facet;
      throw new TrackerRequestError(
        "refused",
        facet === undefined
          ? `label '${l}' is the value of the Jira field '${found.field.name}' (issue_tracker.jira.field_labels.${found.field.configured}), which the adapter reads but does not write; set the field in Jira`
          : `label '${l}' is the value of the Jira field '${found.field.name}', which keeps the ${facet}; give it as the issue's ${facet}, not as a label`,
      );
    }
  }

  /**
   * The site's label names. Jira pages them by offset without a snapshot,
   * so a label added elsewhere mid-read repeats a name across a page edge:
   * the repeat is dropped, and the pages are Jira's own default size, which
   * leaves few page edges for a shift to land on. A label deleted mid-read
   * shifts the other way. The pager walks back up to a page of names and
   * probes once more if needed to find where the unread names begin. It
   * retries the page from there or fails if the shift exceeds one page.
   */
  async function siteLabels(): Promise<string[]> {
    const values = await offsetPages(
      transport,
      { method: "GET", path: "label" },
      {
        items: "values",
        idOf: () => undefined,
        where: "labels",
        strings: true,
        pageSize: LABEL_PAGE,
        dropRepeats: true,
      },
    );
    return values.map((v) => String(v.name));
  }

  /** Link `key` to `target` as the outward side, unless the link exists. */
  async function link(
    key: string,
    type: RelationType,
    target: string,
    signal?: AbortSignal,
  ) {
    checkRelation(key, type, target);
    const types = await client.linkTypes(signal);
    const [from, to] = [
      await client.mustIssue(key, signal),
      await client.mustIssue(target, signal),
    ];
    refuseSameIssue([from.id, to.id], key, target, from.key);
    const existing = relationsOf(from, types);
    if (existing.some((r) => r.type === type && r.issue === to.key)) return;
    const first = types[type][0] as RelationLink;
    const [inward, outward] = first.inverted ? [to, from] : [from, to];
    await transport(
      {
        method: "POST",
        path: "issueLink",
        body: {
          type: { name: first.name },
          inwardIssue: { key: inward.key },
          outwardIssue: { key: outward.key },
        },
      },
      signal,
    );
  }

  /** Remove every link, of any type `link_types` lists, that records `key` blocks `target`. */
  async function unlink(
    key: string,
    type: UnrelateType,
    target: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    checkUnrelation(key, type, target);
    const types = await client.linkTypes(signal);
    const [from, to] = [
      await client.mustIssue(key, signal),
      await client.mustIssue(target, signal),
    ];
    refuseSameIssue([from.id, to.id], key, target, from.key);
    const held = from.links.filter((l) => {
      const relation = relationOfLink(l, types);
      return relation?.type === type && relation.issue === to.key;
    });
    const ids = held.flatMap((l) => (l.id === null ? [] : [l.id]));
    if (ids.length < held.length)
      throw new JiraApiError(
        `issue ${from.key}: a link recording that it ${type} ${to.key} carries no id, so it cannot be removed`,
      );
    for (const id of ids)
      await transport(
        { method: "DELETE", path: `issueLink/${encodeURIComponent(id)}` },
        signal,
      );
    return ids.length > 0;
  }

  const tracker: CoreTracker = {
    adapter: "jira",
    configKey: JSON.stringify(settings.statesByType),
    team: project,
    instance: client.site,
    readinessKey: JSON.stringify(settings.linkTypes),
    commentAuthors: true,
    terminalTimestamps: true,
    stateName: model.stateName,
    stateMaps: model.stateMaps,

    async reach(signal) {
      await client.authenticate(signal);
      try {
        await transport({ method: "GET", path: `project/${project}` }, signal);
      } catch (err) {
        if (err instanceof JiraApiError && err.notFound)
          throw new TrackerConfigError(
            "issue_tracker.team",
            `issue_tracker.team names ${project}, which is no Jira project at ${client.site} the credential can see`,
          );
        throw err;
      }
      await client.poolScope(signal);
      // Each `field_labels` entry resolved against the site: a field it does
      // not name once, or whose values do not read as labels, is refused here
      // rather than at the first issue read.
      await client.fieldLabels(signal);
    },

    async getIssue(key, signal) {
      const issue = await client.issue(key, signal);
      if (issue === null) return null;
      const kids = await client.children(issue.key, false, signal);
      return {
        id: issue.id,
        identifier: issue.key,
        title: issue.title,
        description: issue.description,
        ...(issue.descriptionIncomplete ? { descriptionIncomplete: true } : {}),
        ...(issue.labelsIncomplete ? { labelsIncomplete: true } : {}),
        url: issue.url,
        updatedAt: issue.updatedAt,
        state: model.read(issue).state,
        labels: issue.labels,
        priority: model.priorityOf(issue.priority),
        ...facetValuesOf(issue),
        nativeType: issue.issueType?.name ?? null,
        parent:
          issue.parent === null
            ? null
            : { identifier: issue.parent.key, title: issue.parent.title },
        children: kids.map((k) => summaryOf(k, client)),
        assignee:
          issue.assignee === null
            ? null
            : issue.assignee.displayName || issue.assignee.accountId,
        project: issue.fixVersions[0] ?? null,
      };
    },

    async listComments(key, signal) {
      const out: IssueComment[] = [];
      // One lookup per author per listing, a failed one included, so an
      // endpoint that is down is asked once, not once per comment.
      const lookups = new Map<string, Promise<boolean | null>>();
      for (const c of await client.comments(key, signal)) {
        const author = commentAuthor(c.author);
        // Keyed by what `trusted` reads, so display metadata or property
        // order never splits one account into two lookups.
        const who = c.author as Record<string, unknown> | null;
        const id =
          author === null
            ? null
            : JSON.stringify([who?.accountId, who?.accountType, who?.guest]);
        let lookup = id === null ? undefined : lookups.get(id);
        if (lookup === undefined) {
          // An unavailable or refused lookup leaves this author unvouched
          // for (untrusted, the safe reading); the comments themselves were
          // read. A cancellation travels.
          lookup = client.trusted(c.author, signal).catch(() => {
            signal?.throwIfAborted();
            return null;
          });
          if (id !== null) lookups.set(id, lookup);
        }
        out.push({
          body: c.body,
          createdAt: c.createdAt,
          ...(author === null ? {} : { author: author.name }),
          authorAssociation: commentAssociation(c.author, await lookup),
        });
      }
      return out;
    },

    async listChildren(key) {
      return (await client.children(key)).map((k) => summaryOf(k, client));
    },

    async transition(key, state, signal) {
      const plan = await planMove(key, state, signal);
      if (plan !== null)
        await sendMove(plan.issue, plan.chosen, state, {}, signal);
    },

    async transitionBlocked(key, value, signal) {
      const plan = await planMove(key, "blocked", signal);
      if (plan === null) return [];
      // A field that does not resolve is sent with nothing; the update
      // after the move reports why.
      let unresolved: string | null = null;
      const configured = await blockedFieldsUntil(signal).catch(
        (error: unknown) => {
          signal?.throwIfAborted();
          unresolved = error instanceof Error ? error.message : String(error);
          return [];
        },
      );
      const split = splitForScreen(configured, plan.chosen.screen, value);
      try {
        await sendMove(plan.issue, plan.chosen, "blocked", split.body, signal);
      } catch (error) {
        // Only Jira's answer refusing the move is reworded; an outage, a
        // lost answer or a cancellation travels as it came.
        const refused =
          error instanceof JiraApiError &&
          error.status !== null &&
          error.status >= 400 &&
          error.status < 500 &&
          !error.unavailable &&
          !error.answerLost;
        if (!refused) throw error;
        throw new JiraApiError(
          `${plan.issue.key}: the transition '${plan.chosen.name}' to '${plan.chosen.to}' was refused (${sentWithMove(split, unresolved)}): ${error.message}`,
          error,
        );
      }
      return split.sent.map((f) => f.role);
    },

    async postComment(issue, body, signal) {
      if (signal?.aborted === true)
        throw new JiraApiError("the comment was cancelled before it was sent");
      if (issue.trim() === "")
        throw new TrackerRequestError("invalid", "a comment needs an issue");
      // An answer lost after the request left is reported as the transport
      // says it (the comment may have landed), never settled by reading the
      // history back: a comment in the same words proves nothing about this
      // call. The caller decides whether to write again.
      await transport(
        {
          method: "POST",
          path: `${path(issue)}/comment`,
          body: { body: markdownToAdf(body) },
        },
        signal,
      );
    },

    async deleteComment(key, id) {
      await transport({
        method: "DELETE",
        path: `${path(key)}/comment/${encodeURIComponent(id)}`,
      });
    },

    ...reportOperations(client, stores),
    unavailableFacets: stores.unavailableFacets,
    ...assignerOperations(client),
    ...stateChangeOperations(client),
    ...claimOperations(client),
    ...jiraAttachments(transport),

    async filedAs(issue, options) {
      // A child drafted before its parent exists is placed under the issue
      // type the parent will be filed as.
      const pending =
        issue.parent === undefined ? options?.parentPending : undefined;
      const parent =
        issue.parent === undefined
          ? null
          : await client.mustIssue(issue.parent);
      const facet = await stores.create(issue, {
        issueType:
          pending === undefined
            ? await issueTypeUnder(parent)
            : childTypeUnder(
                await pendingParent(pending),
                await client.issueTypes(),
                settings,
                project,
              ),
        top: parent === null && pending === undefined,
      });
      return {
        labels: [...new Set([...issue.labels, ...facet.add])],
        nativeType: facet.issueType,
      };
    },

    async createIssue(issue) {
      requireTitle(issue.title);
      checkPriority(issue.priority);
      checkLabels(issue.labels);
      stores.refuseLabels(issue.labels, "to file");
      await refuseFieldLabels(issue.labels);
      // Every name resolves before the write, so a typo files nothing.
      const parent =
        issue.parent === undefined
          ? null
          : await client.mustIssue(issue.parent);
      const facet = await stores.create(issue, {
        issueType: await issueTypeUnder(parent),
        top: parent === null,
      });
      checkLabels(facet.add);
      const labels = [...new Set([...issue.labels, ...facet.add])];
      const priority = await priorityField(issue.priority ?? 0);
      const version =
        issue.project === undefined
          ? null
          : await client.version(issue.project);
      // A lost answer is reported, never reconciled against a search for a
      // matching issue: a match by title cannot prove this write filed it.
      const created = record(
        await transport({
          method: "POST",
          path: "issue",
          body: {
            fields: {
              project: { key: project },
              summary: issue.title,
              description: markdownToAdf(issue.description),
              issuetype: { name: facet.issueType },
              ...(labels.length === 0 ? {} : { labels }),
              ...(priority === null ? {} : { priority }),
              ...(parent === null ? {} : { parent: { key: parent.key } }),
              ...(version === null ? {} : { fixVersions: [{ id: version }] }),
              ...facet.fields,
            },
          },
        }),
        "created issue",
      );
      if (typeof created.key !== "string")
        throw new JiraApiError(
          "the created issue's key is missing; the issue may have been filed",
        );
      return {
        identifier: created.key,
        url: `${client.site}/browse/${created.key}`,
      };
    },

    async updateIssue(key, patch: IssuePatch, signal) {
      signal?.throwIfAborted();
      checkPatch(key, patch);
      const labels = [
        ...(patch.addLabels ?? []).map((l) => ({ add: l })),
        ...(patch.removeLabels ?? []).map((l) => ({ remove: l })),
      ];
      const named = labels.map((l) => ("add" in l ? l.add : l.remove));
      checkLabels(named);
      stores.refuseLabels(patch.addLabels ?? [], "to add");
      await refuseFieldLabels(patch.addLabels ?? [], signal);
      if (patch.priority === 0)
        throw new TrackerRequestError(
          "refused",
          "a Jira issue always carries a priority, so priority 0 (none) cannot be set",
        );
      const issue = await client.mustIssue(key, signal);
      await refuseFieldLabels(
        (patch.removeLabels ?? []).filter((l) => !issue.jiraLabels.includes(l)),
        signal,
      );
      const fields = await patchFields(patch, signal);
      const facet = await stores.update(issue, patch, signal);
      Object.assign(fields, facet.fields);
      checkLabels(facet.add);
      labels.push(
        ...facet.add.map((l) => ({ add: l })),
        ...facet.remove
          .filter((l) => !(patch.removeLabels ?? []).includes(l))
          .map((l) => ({ remove: l })),
      );
      const body: Record<string, unknown> = {};
      if (Object.keys(fields).length > 0) body.fields = fields;
      if (labels.length > 0) body.update = { labels };
      // A facet already at its value is no change, and no request.
      if (Object.keys(body).length === 0) return;
      signal?.throwIfAborted();
      try {
        await transport({ method: "PUT", path: path(issue.key), body }, signal);
      } catch (error) {
        // Jira answers a type change across workflows with a bare 400 on
        // `issuetype`: keep its whole answer and add what that means.
        if (
          facet.typeMove !== undefined &&
          error instanceof JiraApiError &&
          error.status === 400 &&
          error.errors.issuetype !== undefined
        )
          throw new TrackerRequestError(
            "unresolved",
            `${error.message}; Jira refused changing ${issue.key} from ${issue.issueType?.name ?? "its issue type"} to ${facet.typeMove.to} for type ${facet.typeMove.value}: Jira changes an issue type by an edit only between issue types of one workflow and field configuration, and the edit screen may not have listed the issue type choices to check beforehand; move ${issue.key} to ${facet.typeMove.to} in Jira, or keep type in labels or a field (store: label or store: field)`,
          );
        throw error;
      }
    },

    async writeBlockedFields(key, value, signal, except = []) {
      const configured = (await blockedFieldsUntil(signal)).filter(
        (f) => !except.includes(f.role),
      );
      // A field whose type cannot take a value was never written, so
      // clearing still clears the fields beside it, then reports the rest.
      const fields: typeof configured = [];
      const skipped: string[] = [];
      for (const f of configured) {
        if (value !== null) {
          fields.push(f);
          continue;
        }
        try {
          blockedFieldValue(f, null);
          fields.push(f);
        } catch (error) {
          if (!(error instanceof TrackerRequestError)) throw error;
          skipped.push(error.message);
        }
      }
      if (fields.length > 0) {
        signal?.throwIfAborted();
        await transport(
          {
            method: "PUT",
            path: path(key),
            body: { fields: blockedFieldsBody(fields, value) },
          },
          signal,
        );
      }
      if (skipped.length > 0)
        throw new TrackerRequestError(
          "invalid",
          `${fields.length > 0 ? `cleared ${fields.map((f) => f.role).join(", ")}; ` : ""}left as they were: ${skipped.join("; ")}`,
        );
      return fields.length > 0;
    },

    async listLabels() {
      const names = await siteLabels();
      names.sort((a, b) => a.localeCompare(b));
      return names.map((name) => ({ name, group: null }));
    },

    fieldLabelProblems(prefixes, signal) {
      return fieldLabelProblems(
        prefixes,
        settings.fieldLabels,
        client.facets,
        () => client.siteFields(signal),
      );
    },

    async searchIssues(text, opts = {}) {
      checkSearchText(text);
      const match = `(summary ~ ${quote(text)} OR description ~ ${quote(text)})`;
      const found = await client.search(
        inProject(
          project,
          match,
          ...(opts.includeClosed === true
            ? []
            : [openClause(model.stateNames("blocked"))]),
        ),
        `issues containing '${text}'`,
      );
      return found
        .filter(
          (i) =>
            opts.includeClosed === true ||
            !["completed", "canceled", "duplicate"].includes(
              model.read(i).state.type,
            ),
        )
        .map((i) => summaryOf(i, client));
    },

    listRelations: relations,

    async dependencyState(key, signal) {
      let raw: unknown;
      try {
        raw = await transport(
          {
            method: "GET",
            path: `issue/${encodeURIComponent(key)}`,
            query: { fields: "status,issuetype,resolution" },
          },
          signal,
        );
      } catch (error) {
        if (error instanceof JiraApiError && error.notFound) return null;
        throw error;
      }
      const { state } = model.read(stateInputOf(raw));
      return CLOSED_STATE_TYPES.some((type) => type === state.type)
        ? "closed"
        : "open";
    },

    relate: link,
    unrelate: unlink,
  };
  tracker.facetReport = (options) => stores.report(options);
  return withFacets(tracker, client.facets, stores.own);

  /** The type and size the adapter keeps itself, read off an issue. */
  function facetValuesOf(issue: JiraIssue) {
    const { unmappedFacets: _, ...values } = stores.read(issue);
    return values;
  }
}
