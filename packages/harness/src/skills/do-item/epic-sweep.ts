/**
 * Propose epic closures without tracker writes, or apply one recorded reply to
 * an earlier proposal after rechecking the closure prerequisites.
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import { classifyChildState } from "../../../../../plugin/shared/pickup/child-state.ts";
import {
  failingAsError,
  parseArgs,
} from "../../../../../plugin/shared/pickup/cli.ts";
import {
  acceptedRows,
  assessEpic,
  createProposal,
  EpicSweepError,
  readScopes,
  verifyApprovedScope,
  type ReadEntry,
  type ScopeAssessment,
  type StatusEntry,
} from "../../../../../plugin/shared/pickup/epic-sweep-plan.ts";
import { epicKeyOf } from "../../../../../plugin/shared/pickup/epic-acceptance.ts";
import { closeAccepted, settleFollowups } from "./lib/epic-sweep-accepted.ts";
import {
  fetchIntegrationHead,
  entriesAt,
  integrationEntries,
} from "../../../../../plugin/shared/pickup/epic-sweep-branch.ts";
import {
  listSweepEpics,
  prepareSweepTracker,
  readSweepEpic,
  readSweepReply,
  validateSweepRemainder,
} from "./lib/epic-sweep-tracker.ts";
import {
  epicChildDisposition,
  type ReconcileVocabulary,
} from "../../../../../plugin/shared/pickup/epic-child.ts";
import type { Issue } from "../../../../../plugin/shared/tracker/port.ts";
import { ownTrackerConfig } from "../../../../../plugin/shared/tracker/config.ts";
import { openTracker } from "../../../../../plugin/shared/tracker/index.ts";
import { issueKeysOf } from "../../../../../plugin/shared/tracker/keys.ts";
import { statesForType } from "../../../../../plugin/shared/tracker/jira/state-maps.ts";

const USAGE =
  "Usage: jig skill do-item epic-sweep --propose --input <file> | --accept --input <file> --proposal <file> --reply <comment-url> | --close-accepted --epic <key> --input <file> [--reply <comment-url>] | --settle-followups --epic <key> --input <file> [--reply <comment-url>]";

const VERDICT_MODES = ["close-accepted", "settle-followups"] as const;

async function committedEntries(
  root: string,
  scopes: ScopeAssessment[],
): Promise<ReadEntry> {
  const entries = scopes.flatMap(({ plan, roadmap }) =>
    [plan, roadmap].flatMap((entry) => (entry ? [entry] : [])),
  );
  return (await integrationEntries(root, entries)).readEntry;
}

async function readJson(path: string): Promise<unknown> {
  return Bun.file(path).json();
}

type Config = ReturnType<typeof ownTrackerConfig>;
type Tracker = ReturnType<typeof openTracker>;

interface Context {
  config: Config;
  root: string;
  tracker: Tracker;
  vocabulary: ReconcileVocabulary &
    Required<Pick<ReconcileVocabulary, "statesByType">>;
  scopes: Map<string, ScopeAssessment>;
}

function stateOf(context: Context, epic: Issue) {
  const { vocabulary } = context;
  return classifyChildState(
    epic.state,
    statesForType(vocabulary.states, vocabulary, epic.nativeType),
  );
}

async function propose(context: Context): Promise<number> {
  const { config, root, tracker, vocabulary, scopes } = context;
  const readEntry = await committedEntries(root, [...scopes.values()]);
  const keys = await listSweepEpics(tracker, config.labels.epic);
  const rows = [];
  const personChecks =
    config.personChecks && issueKeysOf(config)?.normalize(config.personChecks);
  for (const key of keys) {
    const { epic, children } = await readSweepEpic(tracker, key);
    if (personChecks === epic.identifier) continue;
    if (stateOf(context, epic) !== "incomplete") continue;
    rows.push(
      await assessEpic(epic, children, scopes.get(key), readEntry, vocabulary),
    );
  }
  console.log(formatJson(createProposal(rows)));
  return 0;
}

function remainderOf(scope: ScopeAssessment | undefined, epic: string) {
  return (scope?.remainder ?? []).map(({ title, issue }) => {
    if (!issue)
      throw new EpicSweepError(
        `${epic} still needs a linked backlog issue for "${title}"`,
      );
    return { title, issue };
  });
}

/** Recheck one approved epic and return its write phase, or null when it is already closed. */
async function prepareApproved(
  context: Context,
  row: ReturnType<typeof acceptedRows>[number],
  readEntry: ReadEntry,
  replyUrl: string,
): Promise<{ epic: string; apply: () => Promise<void> } | null> {
  const { config, tracker, vocabulary, scopes } = context;
  const { epic, children } = await readSweepEpic(tracker, row.epic);
  const state = stateOf(context, epic);
  if (state === "completed") return null;
  if (state === "abandoned")
    throw new EpicSweepError(
      `${epic.identifier} was abandoned since the proposal`,
    );
  const scope = scopes.get(row.epic);
  const fresh = await assessEpic(epic, children, scope, readEntry, vocabulary);
  verifyApprovedScope(row, fresh);
  await validateSweepRemainder(tracker, epic, remainderOf(scope, row.epic));
  const apply = await prepareSweepTracker(tracker, {
    epic,
    ...(config.personChecks === undefined
      ? {}
      : { personChecks: config.personChecks }),
    personTails: row.personTails,
    ordinaryTails: row.ordinaryTails,
    operatorSteps: fresh.operatorSteps,
    replyUrl,
    classifyTail(child) {
      const kind = epicChildDisposition(child, vocabulary);
      if (kind === "person-check") return "person";
      if (kind === "extractable-tail") return "ordinary";
      return null;
    },
  });
  return { epic: epic.identifier, apply };
}

async function accept(
  context: Context,
  proposal: string,
  replyUrl: string,
): Promise<number> {
  const { root, tracker, scopes } = context;
  const reply = await readSweepReply(tracker, replyUrl);
  const approved = acceptedRows(
    await readJson(proposal),
    reply.body,
    reply.precedingBodies,
  );
  const assessments = approved.map(({ epic }) => {
    const scope = scopes.get(epic);
    if (!scope)
      throw new EpicSweepError(`Missing scope assessment for ${epic}`);
    return scope;
  });
  const readEntry = await committedEntries(root, assessments);
  const pending = [];
  const alreadyClosed = [];
  for (const row of approved) {
    const prepared = await prepareApproved(context, row, readEntry, replyUrl);
    if (prepared === null) alreadyClosed.push(row.epic);
    else pending.push(prepared);
  }
  const closed = [];
  for (const { epic, apply } of pending) {
    await apply();
    closed.push(epic);
  }
  console.log(formatJson({ closed, alreadyClosed }));
  return 0;
}

/** The values each mode needs and refuses. */
const MODE_VALUES: Record<string, { need: string[]; forbid: string[] }> = {
  propose: { need: ["input"], forbid: ["proposal", "reply", "epic"] },
  accept: { need: ["input", "proposal", "reply"], forbid: ["epic"] },
  "close-accepted": { need: ["input", "epic"], forbid: ["proposal"] },
  "settle-followups": { need: ["input", "epic"], forbid: ["proposal"] },
};

/** The usage is valid for the one mode named. */
function validUsage(mode: string, values: Map<string, string>): boolean {
  const rule = MODE_VALUES[mode];
  if (rule === undefined) return false;
  return (
    rule.need.every((name) => values.has(name)) &&
    rule.forbid.every((name) => !values.has(name))
  );
}

function contextFor(
  config: Config,
  root: string,
  scopes: Map<string, ScopeAssessment>,
): Context {
  return {
    config,
    root,
    tracker: openTracker(config, root),
    vocabulary: {
      labels: config.labels,
      states: config.states,
      statesByType: config.adapter === "jira" ? config.jira.statesByType : {},
    },
    scopes,
  };
}

/** The epic's key as the tracker writes it, and its entry in the scope input. */
function scopeOf(context: Context, epicKey: string) {
  const normalized = epicKeyOf(issueKeysOf(context.config), epicKey);
  const scope = context.scopes.get(normalized.toUpperCase());
  if (scope === undefined)
    throw new EpicSweepError(`Missing scope assessment for ${normalized}`);
  return { normalized, scope };
}

async function verdictMode(
  context: Context,
  mode: (typeof VERDICT_MODES)[number],
  epicKey: string,
  replyUrl: string | undefined,
): Promise<number> {
  const { config, root, tracker, vocabulary } = context;
  const { normalized, scope } = scopeOf(context, epicKey);
  const accepted = {
    tracker,
    vocabulary,
    personChecks: config.personChecks,
    scope,
    integration: async (entries: readonly StatusEntry[]) => {
      const commit = await fetchIntegrationHead(root);
      return { commit, readEntry: await entriesAt(root, commit, entries) };
    },
  };
  const result =
    mode === "close-accepted"
      ? await closeAccepted(accepted, normalized, replyUrl)
      : await settleFollowups(accepted, normalized, replyUrl);
  console.log(formatJson(result));
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: ["propose", "accept", ...VERDICT_MODES],
    values: ["input", "proposal", "reply", "epic"],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const { flags, values } = parsed.args;
  const [mode] = [...flags];
  if (flags.size !== 1 || mode === undefined || !validUsage(mode, values)) {
    console.error(USAGE);
    return 2;
  }
  const input = values.get("input") as string;
  const replyUrl = values.get("reply");

  return failingAsError(false, async () => {
    const config = ownTrackerConfig();
    const context = contextFor(
      config,
      consumerRoot(),
      readScopes(await readJson(input)),
    );
    if (mode === "propose") return propose(context);
    if (mode === "close-accepted" || mode === "settle-followups")
      return verdictMode(context, mode, values.get("epic") as string, replyUrl);
    const proposal = values.get("proposal");
    if (!proposal || !replyUrl) return 2;
    return accept(context, proposal, replyUrl);
  });
}
