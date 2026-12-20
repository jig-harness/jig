/**
 * An in-memory tracker holding one epic, its children and their comments,
 * for the epic acceptance snapshot, the verdict poster and the sweep's
 * verdict-backed modes.
 */
import { isoFromMs, parseMs } from "../../time.ts";
import type { IntegrationReader } from "../../../../packages/harness/src/shared/pickup/epic-acceptance.ts";
import type { ScopeAssessment } from "../../../../packages/harness/src/shared/pickup/epic-sweep-plan.ts";
import {
  DEFAULT_VOCABULARY,
  type ReconcileVocabulary,
} from "../../../../packages/harness/src/shared/pickup/epic-child.ts";
import type {
  CanonicalState,
  CommentFact,
  Issue,
  IssueFact,
  IssueRelation,
} from "../../tracker/port.ts";

const REPO = "https://github.com/example/project";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const STATES: Record<string, { name: string; type: string }> = {
  done: { name: "Done", type: "completed" },
  canceled: { name: "Canceled", type: "canceled" },
  backlog: { name: "Backlog", type: "backlog" },
  in_progress: { name: "In Progress", type: "started" },
  todo: { name: "Todo", type: "unstarted" },
};

export function issue(key: string, fields: Partial<Issue> = {}): Issue {
  return {
    id: `id-${key}`,
    identifier: key,
    title: `Issue ${key}`,
    url: `${REPO}/issues/${key.slice(1)}`,
    state: STATES.todo as Issue["state"],
    description: "",
    labels: [],
    nativeType: null,
    isEpic: false,
    parent: null,
    children: [],
    assignee: null,
    project: null,
    priority: 0,
    type: null,
    size: null,
    ...fields,
  };
}

export interface WorldOptions {
  title?: string;
  description?: string;
  labels?: string[];
  terminalTimestamps?: boolean;
}

/** A person's reply, posted on `key` by a trusted writer. */
type Reply = (
  key: string,
  body: string,
  fields?: Partial<CommentFact>,
) => string;

export function world(options: WorldOptions = {}) {
  const issues = new Map<string, Issue>();
  const terminal = new Map<string, string>();
  const comments = new Map<string, CommentFact[]>();
  const relations = new Map<string, IssueRelation[]>();
  const actions: string[] = [];
  const present = new Set<string>();
  let clock = parseMs("2026-12-01T00:00:00.000Z");
  let commentId = 0;
  const tick = () => {
    clock += 60_000;
    return isoFromMs(clock);
  };
  const epic = issue("#1", {
    title: options.title ?? "Item 61: Deliver the feature",
    description: options.description ?? "## Goal\n\nDeliver the feature.",
    labels: options.labels ?? ["epic"],
    isEpic: true,
    nativeType: "Epic",
    state: STATES.in_progress as Issue["state"],
  });
  issues.set(epic.identifier, epic);

  const childrenOf = (key: string) =>
    [...issues.values()]
      .filter((item) => item.parent?.identifier === key)
      .map((item) => ({
        identifier: item.identifier,
        title: item.title,
        state: item.state,
        labels: item.labels,
        nativeType: item.nativeType,
      }));

  function addChild(
    key: string,
    state: keyof typeof STATES,
    labels: string[] = [],
  ): Issue {
    const child = issue(key, {
      parent: { identifier: epic.identifier },
      state: STATES[state] as Issue["state"],
      labels,
    });
    issues.set(key, child);
    if (["completed", "canceled"].includes(child.state.type))
      terminal.set(key, tick());
    return child;
  }

  function addComment(
    key: string,
    body: string,
    fields: Partial<CommentFact> = {},
  ): string {
    commentId += 1;
    const url = `${REPO}/issues/${key.slice(1)}#issuecomment-${commentId}`;
    comments.set(key, [
      ...(comments.get(key) ?? []),
      {
        id: `c${commentId}`,
        url,
        body,
        createdAt: tick(),
        trusted: true,
        authorRepositoryWriter: true,
        author: { id: "writer", name: "writer" },
        ...fields,
      },
    ]);
    return url;
  }

  const reply: Reply = (key, body, fields = {}) =>
    addComment(key, body, {
      author: { id: "person", name: "person" },
      ...fields,
    });

  const tracker = {
    adapter: "github",
    team: "example/project",
    terminalTimestamps: options.terminalTimestamps ?? true,
    async getIssue(key: string): Promise<Issue | null> {
      const found = issues.get(key);
      return found === undefined
        ? null
        : { ...found, children: childrenOf(key) };
    },
    async listChildren(key: string) {
      return childrenOf(key);
    },
    async issuesByKeys(keys: ReadonlyArray<string>) {
      const facts = new Map<string, IssueFact>();
      for (const key of keys) {
        const found = issues.get(key);
        if (found === undefined) continue;
        facts.set(key, {
          id: key,
          title: found.title,
          labels: found.labels,
          createdAt: "2026-11-01T00:00:00.000Z",
          completedAt: null,
          terminalAt: terminal.get(key) ?? null,
          stateType: found.state.type,
          description: found.description,
          ancestors: [],
        });
      }
      return facts;
    },
    async listRelations(key: string) {
      return relations.get(key) ?? [];
    },
    async relate(key: string, type: "related", target: string) {
      actions.push(`link ${key} ${target}`);
      relations.set(key, [
        ...(relations.get(key) ?? []),
        { type, issue: target },
      ]);
    },
    async issueComments(key: string) {
      return { uuid: key, comments: comments.get(key) ?? [] };
    },
    async postComment(key: string, body: string) {
      actions.push(`comment ${key}`);
      addComment(key, body);
    },
    async updateIssue(key: string, patch: { parent?: string | null }) {
      actions.push(`parent ${key} ${patch.parent}`);
      const found = issues.get(key);
      if (found)
        found.parent = patch.parent ? { identifier: patch.parent } : null;
    },
    async transition(key: string, state: CanonicalState) {
      actions.push(`state ${key} ${state}`);
      const found = issues.get(key);
      if (found && STATES[state]) {
        found.state = STATES[state] as Issue["state"];
        if (["completed", "canceled"].includes(found.state.type))
          terminal.set(key, tick());
      }
    },
    stateName(state: CanonicalState) {
      return STATES[state]?.name ?? null;
    },
  };

  const integration: IntegrationReader = async () => ({
    commit: COMMIT,
    readEntry: async (entry) => present.has(entry.path),
  });

  const vocabulary: ReconcileVocabulary = DEFAULT_VOCABULARY;

  const scope = (fields: Partial<ScopeAssessment> = {}): ScopeAssessment => ({
    epic: epic.identifier,
    plan: null,
    roadmap: null,
    remainder: [],
    ...fields,
  });

  return {
    epic,
    issues,
    terminal,
    comments,
    relations,
    actions,
    present,
    tracker,
    integration,
    vocabulary,
    scope,
    addChild,
    addComment,
    reply,
    options: { vocabulary, integration },
  };
}
