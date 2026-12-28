/**
 * A stateful Jira Cloud site for the planner's adapter test: the real Jira
 * adapter (`shared/tracker/jira/`) runs over a fake transport
 * that answers each REST request in Jira's response shape from an in-memory
 * project, and applies each write to it, so the planner's read-backs and its
 * final re-read see what it wrote.
 *
 * The model stores what Jira stores: a description as ADF (as the adapter
 * sent it), an issue link once, shown on both of its issues, a resolution
 * with a closed status, a priority as a name.
 */

import { JIG_TAXONOMY } from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  PRIORITIES,
  SITE as FACET_SITE,
  STORES,
} from "../../../../plugin/shared/__tests__/tracker/jira-facet-fixtures.ts";
import {
  type Call,
  comments as commentsPage,
  jira,
  type Overlay,
  page,
  SITE,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import { markdownToAdf } from "../../../../packages/harness/src/shared/tracker/jira/adf.ts";
import type { Tracker } from "../../../../plugin/shared/tracker/port.ts";
import type { PlanTracker } from "../../../../packages/harness/src/skills/plan-epic/lib/tracker-read.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";

/** The Size field's option for each size facet value, as the site's field keeps it. */
const SIZE_OF: Record<string, { id: string; value: string }> = {
  xs: { id: "o0", value: "XS" },
  small: { id: "o1", value: "S" },
  medium: { id: "o2", value: "M" },
  large: { id: "o3", value: "L" },
  xl: { id: "o4", value: "XL" },
};

/** The statuses of the site's one workflow, with the category each sits in. */
const STATUSES: Record<string, "new" | "indeterminate" | "done"> = {
  "To Do": "new",
  "In Progress": "indeterminate",
  "Ops Pending": "indeterminate",
  Done: "done",
  Canceled: "done",
  Duplicate: "done",
};

const CATEGORY_NAME = {
  new: "To Do",
  indeterminate: "In Progress",
  done: "Done",
};

export interface SiteIssue {
  key: string;
  summary: string;
  /** What the site holds: ADF. */
  description: unknown;
  status: string;
  resolution: string | null;
  priority: string;
  /** The Size field's value (`S`), or `null`. */
  size: string | null;
  labels: string[];
  parent: string | null;
  type: string;
}

/** A link as Jira stores it: the issue shown with `outwardIssue` is `from`. */
export interface SiteLink {
  id: string;
  type: string;
  from: string;
  to: string;
}

export interface IssueSpec {
  summary?: string;
  /** Markdown, stored as ADF. */
  description?: string;
  status?: string;
  priority?: string;
  /** A size facet value (`small`). */
  size?: keyof typeof SIZE_OF | null;
  labels?: string[];
  parent?: string | null;
  type?: string;
}

const LINK_TYPES = {
  issueLinkTypes: [
    { id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" },
    { id: "2", name: "Relates", inward: "relates to", outward: "relates to" },
    {
      id: "3",
      name: "Duplicate",
      inward: "is duplicated by",
      outward: "duplicates",
    },
    { id: "5", name: "Precedes", inward: "follows", outward: "precedes" },
  ],
};

/** The transitions out of a status: this site's workflow lets any open issue reach any closed status. */
function transitionsFrom(status: string) {
  return Object.keys(STATUSES)
    .filter((to) => to !== status && !(STATUSES[status] === "done"))
    .map((to, i) => ({
      id: String(11 + i),
      name: `to ${to}`,
      to: { id: `st-${to.replace(/\s/g, "")}`, name: to },
      fields:
        STATUSES[to] === "done"
          ? { resolution: { required: true, name: "Resolution" } }
          : {},
    }));
}

/** The parts of a request body the site reads. */
interface RequestBody {
  jql?: string;
  fields?: {
    description?: unknown;
    priority?: { id: string };
    resolution?: { name: string };
  };
  transition?: { id: string };
  body?: unknown;
  type?: { name: string };
  inwardIssue?: { key: string };
  outwardIssue?: { key: string };
}

export class JiraSite {
  readonly issues = new Map<string, SiteIssue>();
  links: SiteLink[] = [];
  readonly comments = new Map<string, unknown[]>();
  /** Every request, as the transport saw it. */
  readonly calls: Call[] = [];
  private nextLink = 100;
  /** What a hook may do to the site while a request is answered (a person editing it). */
  onRequest: (call: Call, site: JiraSite) => void = () => undefined;

  add(key: string, spec: IssueSpec = {}): this {
    this.issues.set(key, {
      key,
      summary: spec.summary ?? `Issue ${key}`,
      description:
        spec.description === undefined ? null : markdownToAdf(spec.description),
      status: spec.status ?? "To Do",
      resolution: null,
      priority: spec.priority ?? "Medium",
      size:
        spec.size === null
          ? null
          : (SIZE_OF[spec.size ?? "small"]?.value ?? null),
      labels: spec.labels ?? [],
      parent: spec.parent ?? null,
      type: spec.type ?? "Task",
    });
    return this;
  }

  /**
   * `from` blocks `to`, as a link of `type`. A link type configured
   * `inverted` is held by the blocked issue, which shows it as outward.
   */
  block(from: string, to: string, type = "Blocks", inverted = false): this {
    this.links.push(
      inverted
        ? { id: `l${this.nextLink++}`, type, from: to, to: from }
        : { id: `l${this.nextLink++}`, type, from, to },
    );
    return this;
  }

  issue(key: string): SiteIssue {
    const found = this.issues.get(key);
    if (found === undefined) throw new Defect(`fixture: no issue ${key}`);
    return found;
  }

  /** The writes the transport saw, as routes. */
  get writes(): string[] {
    return this.calls
      .filter((c) => c.method !== "GET" && c.path !== "search/jql")
      .map((c) => c.route);
  }

  private fields(issue: SiteIssue): Record<string, unknown> {
    const category = STATUSES[issue.status] ?? "new";
    const n = issue.key.split("-")[1] ?? "0";
    return {
      summary: issue.summary,
      description: issue.description,
      status: {
        id: `st-${issue.status.replace(/\s/g, "")}`,
        name: issue.status,
        statusCategory: { key: category, name: CATEGORY_NAME[category] },
      },
      resolution: issue.resolution === null ? null : { name: issue.resolution },
      resolutiondate: null,
      statuscategorychangedate: null,
      priority: { name: issue.priority },
      labels: issue.labels,
      issuetype: {
        name: issue.type,
        subtask: false,
        hierarchyLevel: issue.type === "Epic" ? 1 : 0,
      },
      parent:
        issue.parent === null
          ? undefined
          : { key: issue.parent, fields: { summary: `Issue ${issue.parent}` } },
      subtasks: [],
      assignee: null,
      fixVersions: [],
      issuelinks: [
        ...this.links
          .filter((l) => l.from === issue.key)
          .map((l) => ({
            id: l.id,
            type: { name: l.type },
            outwardIssue: { key: l.to },
          })),
        ...this.links
          .filter((l) => l.to === issue.key)
          .map((l) => ({
            id: l.id,
            type: { name: l.type },
            inwardIssue: { key: l.from },
          })),
      ],
      created: `2026-01-0${Number(n) % 9 || 1}T09:00:00.000+0000`,
      updated: "2026-01-02T09:00:00.000+0000",
      customfield_10050:
        issue.size === null
          ? null
          : { id: `o-${issue.size}`, value: issue.size },
    };
  }

  private raw(issue: SiteIssue): Record<string, unknown> {
    const n = issue.key.split("-")[1] ?? "0";
    return {
      id: `100${n}`,
      key: issue.key,
      self: `${SITE}/rest/api/3/issue/100${n}`,
      fields: this.fields(issue),
    };
  }

  /** The issues a search's JQL selects. */
  private search(jql: string): unknown[] {
    const parents = /(?:^|AND )parent (?:= (\S+)|in \(([^)]*)\))/.exec(jql);
    if (parents !== null) {
      const wanted = (parents[1] ?? parents[2] ?? "")
        .split(",")
        .map((k) => k.trim());
      return [...this.issues.values()].filter(
        (i) => i.parent !== null && wanted.includes(i.parent),
      );
    }
    const keys = /^key in \(([^)]*)\)/.exec(jql)?.[1];
    if (keys !== undefined)
      return keys.split(",").flatMap((k) => this.issues.get(k.trim()) ?? []);
    const label = /labels in \("([^"]+)"\)/.exec(jql)?.[1];
    if (label !== undefined)
      return [...this.issues.values()].filter(
        (i) =>
          i.labels.includes(label) && (STATUSES[i.status] ?? "new") !== "done",
      );
    throw new Defect(`fixture: unexpected JQL ${jql}`);
  }

  /** Answer one request, applying a write to the site. */
  answer = (call: Call): unknown => {
    this.calls.push(call);
    this.onRequest(call, this);
    const body = call.body as RequestBody;
    const issueRoute = /^(GET|PUT) issue\/([A-Z]+-\d+)$/.exec(call.route);
    if (call.route === "GET myself")
      return { accountId: "5b10ac8d82e05b22cc7d4ef6", timeZone: "UTC" };
    if (call.route === "GET project/ENG") return { key: "ENG" };
    if (call.route === "GET issueLinkType") return LINK_TYPES;
    if (call.route === "GET priority/search") return PRIORITIES;
    if (call.route === "POST search/jql")
      return page(
        ...this.search(String(body.jql)).map((i) => this.raw(i as SiteIssue)),
      );
    if (issueRoute?.[1] === "GET") {
      const found = this.issues.get(issueRoute[2] as string);
      return found === undefined ? new Error("HTTP 404") : this.raw(found);
    }
    if (issueRoute?.[1] === "PUT") {
      const found = this.issue(issueRoute[2] as string);
      const fields = body.fields ?? {};
      if (fields.description !== undefined)
        found.description = fields.description;
      if (fields.priority !== undefined)
        found.priority =
          PRIORITIES.values.find((p) => p.id === fields.priority?.id)?.name ??
          found.priority;
      return null;
    }
    const transitions = /^(GET|POST) issue\/([A-Z]+-\d+)\/transitions$/.exec(
      call.route,
    );
    if (transitions?.[1] === "GET")
      return {
        transitions: transitionsFrom(
          this.issue(transitions[2] as string).status,
        ),
      };
    if (transitions?.[1] === "POST") {
      const found = this.issue(transitions[2] as string);
      const chosen = transitionsFrom(found.status).find(
        (t) => t.id === body.transition?.id,
      );
      if (chosen === undefined) return new Error("HTTP 400 transition");
      found.status = chosen.to.name;
      found.resolution =
        STATUSES[chosen.to.name] === "done"
          ? String(body.fields?.resolution?.name ?? "Done")
          : null;
      return null;
    }
    if (/^POST issue\/[A-Z]+-\d+\/comment$/.test(call.route)) {
      const key = /issue\/([A-Z]+-\d+)\//.exec(call.path)?.[1] as string;
      this.comments.set(key, [...(this.comments.get(key) ?? []), body.body]);
      return { id: String(this.comments.get(key)?.length) };
    }
    if (call.route === "POST issueLink") {
      this.links.push({
        id: `l${this.nextLink++}`,
        type: String(body.type?.name),
        from: String(body.inwardIssue?.key),
        to: String(body.outwardIssue?.key),
      });
      return null;
    }
    const unlink = /^DELETE issueLink\/(\S+)$/.exec(call.route);
    if (unlink !== null) {
      this.links = this.links.filter((l) => l.id !== unlink[1]);
      return null;
    }
    const commentRead = /^GET issue\/([A-Z]+-\d+)\/comment$/.exec(call.route);
    if (commentRead !== null)
      return commentsPage(
        ...(this.comments.get(commentRead[1] as string) ?? []).map((b, i) => ({
          id: String(i + 1),
          body: b as never,
          created: "2026-01-03T09:00:00.000+0000",
        })),
      );
    const site = FACET_SITE[call.route as keyof typeof FACET_SITE];
    if (site !== undefined) return site;
    return new Error(`fixture: unexpected request ${call.route}`);
  };
}

/** The real Jira adapter over `site`, configured like an overlay with the Size field and, optionally, link types. */
export function jiraOver(
  site: JiraSite,
  overlay: Overlay = {},
): { tracker: PlanTracker; adapter: Tracker } {
  const merged: Overlay = {
    issue_tracker: {
      ...STORES.issue_tracker,
      ...overlay.issue_tracker,
    },
    taxonomy: JIG_TAXONOMY,
  };
  const { t } = jira((call) => site.answer(call), merged);
  return { tracker: t, adapter: t };
}
