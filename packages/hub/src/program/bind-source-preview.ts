// Scope: classify current Linear issues with the pickup evaluator and report possible
// dispatcher claim refusals. Uses stored Hub state when provisioned, without a running Hub.
import { matchedHoldLabel } from "@jig/protocol/hold-labels";
import type { WaitReason } from "../core/eligibility/index.ts";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { LINEAR_WORKFLOW } from "../intake/linear-facts.ts";
import { issueTarget } from "../intake/targets.ts";
import { routeRefusalText } from "../intake/team-repositories.ts";
import {
  OPEN_PICKUP_WORKFLOWS,
  type PickupWorkState,
  type PickupWorkStates,
} from "../storage/pickups.ts";
import { canonicalJson } from "../storage/records.ts";
import type { RepoHoldLabels } from "../storage/repo-hold-labels.ts";
import type { SourceItemView } from "../storage/source-model.ts";
import type {
  LinearCheckIssue,
  LinearStateInfo,
  LinearTeamInfo,
} from "./bind-source-client.ts";
import type {
  ResolvedClaimAssignee,
  VerifiedLinearSetup,
} from "./bind-source-check.ts";
import { type LinearTeamTarget, teamRepositories } from "./issue-offers.ts";
import {
  type Answers,
  linearIssueNames,
  type PickupCandidate,
} from "./pickup-input.ts";
import { decidePickups } from "./pickups.ts";
import { GITHUB_FORGE } from "./sources-config.ts";

export type ExclusionKind = "label" | "state" | "assignee" | "team" | "blocked";

export interface IssueExclusionReason {
  readonly kind: ExclusionKind;
  readonly detail: string;
}

export interface LinearMatch {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly teamKey: string;
  readonly teamId: string;
  readonly state: string;
  readonly assignee: string | null;
  readonly claimRefusals?: readonly IssueExclusionReason[];
}

export interface SkippedIssueSummary
  extends Omit<LinearMatch, "claimRefusals"> {
  readonly reasons: readonly IssueExclusionReason[];
}

const PREVIEW_BASE_SHA = "0".repeat(40);

function workflowOfStateType(
  stateType: string,
): (typeof LINEAR_WORKFLOW)[keyof typeof LINEAR_WORKFLOW] | undefined {
  return Object.hasOwn(LINEAR_WORKFLOW, stateType)
    ? LINEAR_WORKFLOW[stateType as keyof typeof LINEAR_WORKFLOW]
    : undefined;
}

/** Intake filter matching `linear-reader.ts` + `storage/pickups.ts` `pickupWork`.
 * Both compare the pickup label exactly, so the preview does too: it must not
 * list an issue that the Hub never offers. */
function intakeExclusionReasons(
  issue: LinearCheckIssue,
  rules: {
    readonly checkedTeamIds: ReadonlySet<string>;
    readonly pickupLabel: string | undefined;
  },
): IssueExclusionReason[] {
  const reasons: IssueExclusionReason[] = [];
  if (!rules.checkedTeamIds.has(issue.team.id)) {
    reasons.push({
      kind: "team",
      detail: `team ${issue.team.key} (${issue.team.id}) is outside the checked team(s)`,
    });
  }
  if (rules.pickupLabel === undefined) {
    reasons.push({
      kind: "label",
      detail: "sources.linear.pickupLabel is not configured",
    });
  } else if (!issue.labels.includes(rules.pickupLabel)) {
    reasons.push({
      kind: "label",
      detail: `missing pickup label "${rules.pickupLabel}"`,
    });
  }
  if (issue.trashed) {
    reasons.push({ kind: "state", detail: "issue is trashed" });
  } else {
    const workflow = workflowOfStateType(issue.state.type);
    if (!workflow || !OPEN_PICKUP_WORKFLOWS.has(workflow)) {
      reasons.push({
        kind: "state",
        detail: `state "${issue.state.name}" is ${issue.state.type}`,
      });
    }
  }
  return reasons;
}

/** Later dispatcher claim refusal checks (distinct from Hub poller offer eligibility). */
function claimRefusalReasons(
  issue: LinearCheckIssue,
  claimState: LinearStateInfo | undefined,
  claimAssignee: ResolvedClaimAssignee | undefined,
): IssueExclusionReason[] {
  const reasons: IssueExclusionReason[] = [];
  if (
    claimState !== undefined &&
    issue.state.type === "started" &&
    issue.state.id !== claimState.id
  )
    reasons.push({
      kind: "state",
      detail: `dispatcher claim would refuse: already in started state "${issue.state.name}" (claim.state is "${claimState.name}")`,
    });
  if (claimAssignee !== undefined && issue.assignee !== null) {
    if (claimAssignee.mode === "viewer")
      reasons.push({
        kind: "assignee",
        detail: `dispatcher claim may refuse: assigned to ${issue.assignee.displayName} (${issue.assignee.id}); with claim.assignee "viewer" a read-only check cannot confirm the write token's user (leave unassigned or set claim.assignee to a user ID)`,
      });
    else if (issue.assignee.id !== claimAssignee.id)
      reasons.push({
        kind: "assignee",
        detail: `dispatcher claim would refuse: assigned to ${issue.assignee.displayName} (${issue.assignee.id}), expected unassigned or ${claimAssignee.displayName}`,
      });
  }
  return reasons;
}

function buildSourceItemView(
  partition: string,
  item: string,
  repositoryId: string,
  issue: LinearCheckIssue,
  nowMs: number,
): SourceItemView {
  const labelsCoverage = issue.labelsTruncated ? "unknown" : "complete";
  const blockersCoverage = issue.blockersTruncated ? "unknown" : "complete";
  return {
    partition,
    item,
    kind: "issue",
    repositoryId,
    evidenceRevision: 1,
    verification: "current",
    historyCoverage: "unknown",
    families: {
      issueLabels: {
        revision: nowMs,
        trust: "trusted",
        coverage: labelsCoverage,
      },
      blockedBy: {
        revision: nowMs,
        trust: "trusted",
        coverage: blockersCoverage,
      },
    },
    presence: {},
    state: issue.state.name,
    workflow: workflowOfStateType(issue.state.type) ?? null,
    issueKey: issue.identifier,
    prNumber: null,
    title: issue.title,
    closedAtMs: null,
    priority: issue.priority,
    epicId: null,
    parentId: null,
    assignee: issue.assignee?.displayName ?? null,
    author: null,
    isDraft: null,
    commentCount: null,
    unresolvedThreadCount: null,
    mergeableState: null,
    ciStatus: null,
    additions: null,
    deletions: null,
    changedFiles: null,
    headSha: null,
    baseSha: null,
    readinessExpiresAtMs: null,
    approval: null,
    labels: issue.labels,
    assigneeId: null,
    assignees: [],
    requestedReviewers: [],
  };
}

function toPickupCandidate(
  names: ReturnType<typeof linearIssueNames>,
  repositoryId: string,
  issue: LinearCheckIssue,
  nowMs: number,
): PickupCandidate {
  const item = issueTarget(issue.team.id, issue.id);
  const workId = names.workIdOf(item);
  return {
    names,
    teamId: issue.team.id,
    issue: {
      item: buildSourceItemView(
        names.partition,
        item,
        repositoryId,
        issue,
        nowMs,
      ),
      workId,
      target: canonicalJson([names.partition, item]),
      watermark: 1,
      current: true,
      blockers: issue.blockers.map((b) => {
        const wf = workflowOfStateType(b.stateType);
        const closed = b.trashed || !wf || !OPEN_PICKUP_WORKFLOWS.has(wf);
        return {
          partition: names.partition,
          item: issueTarget(b.teamId ?? issue.team.id, b.id),
          state: closed ? "closed" : "open",
        };
      }),
      stopped: false,
      evaluation: 0,
      record: {},
    },
  };
}

function translateWaitReason(
  reason: WaitReason,
  issue: LinearCheckIssue,
  blockerByWorkId: ReadonlyMap<string, string>,
  holdLabels?: RepoHoldLabels,
): IssueExclusionReason[] {
  if (reason.code === "held") {
    const held =
      holdLabels === null
        ? undefined
        : matchedHoldLabel(issue.labels, holdLabels);
    if (held !== undefined)
      return [{ kind: "label", detail: `carries "${held}"` }];
    return [{ kind: "state", detail: "held" }];
  }
  if (reason.code === "blocked-by")
    return reason.blockerIds.map((id) => ({
      kind: "blocked",
      detail: `blocked by open issue ${blockerByWorkId.get(id) ?? id}`,
    }));
  if (reason.code === "not-ready") {
    const out: IssueExclusionReason[] = [];
    if (issue.labelsTruncated)
      out.push({
        kind: "label",
        detail: "issue has more labels than one page holds (partial read)",
      });
    if (issue.blockersTruncated)
      out.push({
        kind: "blocked",
        detail:
          "issue has more inverse relations than one page holds (partial read)",
      });
    return out.length > 0 ? out : [{ kind: "state", detail: "not ready" }];
  }
  if (reason.code === "not-enrolled")
    return [
      {
        kind: "team",
        detail: `team ${issue.team.key} (${issue.team.id}) or target repository is not bound`,
      },
    ];
  return [{ kind: "state", detail: reason.code }];
}

const summaryOf = (
  issue: LinearCheckIssue,
): Omit<LinearMatch, "claimRefusals"> => ({
  id: issue.id,
  identifier: issue.identifier,
  title: issue.title,
  teamKey: issue.team.key,
  teamId: issue.team.id,
  state: issue.state.name,
  assignee: issue.assignee?.displayName ?? null,
});

function withStoredHubState(
  candidate: PickupCandidate,
  stored: PickupWorkState,
): PickupCandidate {
  return {
    ...candidate,
    issue: {
      ...candidate.issue,
      watermark:
        stored.watermark > 0 ? stored.watermark : candidate.issue.watermark,
      stopped: stored.stopped,
      evaluation: stored.evaluation,
      record: stored.record,
      ...(stored.remaining === undefined
        ? {}
        : { remaining: stored.remaining }),
      ...(stored.hold === undefined ? {} : { hold: stored.hold }),
      ...(stored.offer === undefined ? {} : { offer: stored.offer }),
      ...(stored.attempt === undefined ? {} : { attempt: stored.attempt }),
    },
  };
}

function dedupeIssues(
  issues: readonly LinearCheckIssue[],
): readonly LinearCheckIssue[] {
  const seen = new Map<string, LinearCheckIssue>();
  for (const issue of issues) {
    if (!seen.has(issue.id)) seen.set(issue.id, issue);
  }
  return [...seen.values()];
}

/** Issue IDs that pass the live intake filter and need stored Hub state. */
export function liveCandidateIssueIds(
  issues: readonly LinearCheckIssue[],
  rules: {
    readonly checkedTeamIds: ReadonlySet<string>;
    readonly pickupLabel: string | undefined;
  },
): readonly string[] {
  return dedupeIssues(issues)
    .filter((issue) => intakeExclusionReasons(issue, rules).length === 0)
    .map((issue) => issue.id);
}

function registerBlockers(
  names: ReturnType<typeof linearIssueNames>,
  issue: LinearCheckIssue,
  blockerByWorkId: Map<string, string>,
): void {
  for (const b of issue.blockers) {
    const bItem = issueTarget(b.teamId ?? issue.team.id, b.id);
    blockerByWorkId.set(names.workIdOf(bItem), b.identifier);
  }
}

export function classifyCheckIssues(options: {
  readonly organizationId: string;
  readonly team: LinearTeamTarget;
  /** The IDs of the repositories confirmed for the team. */
  readonly confirmed: ReadonlySet<string>;
  readonly issues: readonly LinearCheckIssue[];
  readonly pickupLabel: string | undefined;
  readonly claimState: LinearStateInfo | undefined;
  readonly claimAssignee: ResolvedClaimAssignee | undefined;
  readonly nowMs: number;
  readonly hubWork?:
    | (Pick<PickupWorkStates, "quarantine" | "states"> & {
        readonly holdLabels?: ReadonlyMap<string, RepoHoldLabels>;
      })
    | undefined;
}): {
  readonly linearMatches: readonly LinearMatch[];
  readonly linearExclusions: readonly SkippedIssueSummary[];
} {
  const names = linearIssueNames(GITHUB_FORGE, {
    organizationId: options.organizationId,
    teams: [options.team],
  });
  const repositories = teamRepositories(options.team);
  const rules = {
    checkedTeamIds: new Set([options.team.teamId]),
    pickupLabel: options.pickupLabel,
  };
  const candidates: PickupCandidate[] = [];
  const byWorkId = new Map<string, LinearCheckIssue>();
  const storedByWorkId = new Map(
    (options.hubWork?.states ?? []).map((state) => [state.workId, state]),
  );
  const blockerByWorkId = new Map<string, string>();
  const linearExclusions: SkippedIssueSummary[] = [];

  for (const issue of dedupeIssues(options.issues)) {
    const intakeReasons = intakeExclusionReasons(issue, rules);
    if (intakeReasons.length > 0) {
      linearExclusions.push({ ...summaryOf(issue), reasons: intakeReasons });
      continue;
    }
    const candidate = toPickupCandidate(
      names,
      options.team.repository.repositoryId,
      issue,
      options.nowMs,
    );
    const stored = storedByWorkId.get(candidate.issue.workId);
    if (stored?.coveredByTakeover) {
      linearExclusions.push({
        ...summaryOf(issue),
        reasons: [{ kind: "state", detail: "covered-by-takeover" }],
      });
      continue;
    }
    candidates.push(
      stored === undefined ? candidate : withStoredHubState(candidate, stored),
    );
    byWorkId.set(candidate.issue.workId, issue);
    registerBlockers(names, issue, blockerByWorkId);
  }

  const answers: Answers = {
    served: new Set(repositories),
    servedTeams: new Map([[options.team.teamId, options.confirmed]]),
    granted: new Set(repositories),
    bases: new Map(
      repositories.map((repository) => [
        repository,
        {
          baseSha: PREVIEW_BASE_SHA,
          baseBranch: repository.baseBranch ?? "main",
        },
      ]),
    ),
    holdLabels: new Map(
      repositories.flatMap((repository) => {
        const held = options.hubWork?.holdLabels?.get(repository.repositoryId);
        return held === undefined ? [] : [[repository, held] as const];
      }),
    ),
  };
  const decision = decidePickups(
    candidates,
    {
      nowMs: options.nowMs,
      quarantine: options.hubWork?.quarantine ?? {
        active: false,
        endsAtMs: null,
      },
      hostReady: true,
    },
    answers,
  );

  const linearMatches: LinearMatch[] = decision.result.offers.flatMap(
    (offer) => {
      const issue = byWorkId.get(offer.workId);
      return issue
        ? [
            {
              ...summaryOf(issue),
              claimRefusals: claimRefusalReasons(
                issue,
                options.claimState,
                options.claimAssignee,
              ),
            },
          ]
        : [];
    },
  );
  const byId = new Map(
    candidates.map((candidate) => [candidate.issue.workId, candidate]),
  );
  const refusals = new Map(
    decision.unbound.map(({ candidate, refusal }) => [
      candidate.issue.workId,
      refusal,
    ]),
  );
  for (const wait of decision.waiting) {
    const issue = byWorkId.get(wait.workId);
    const candidate = byId.get(wait.workId);
    if (!issue || !candidate) continue;
    const refusal = refusals.get(wait.workId);
    if (refusal) {
      linearExclusions.push({
        ...summaryOf(issue),
        reasons: [{ kind: "label", detail: routeRefusalText(refusal) }],
      });
      continue;
    }
    const { repository } = names.resolve(candidate.issue.item);
    linearExclusions.push({
      ...summaryOf(issue),
      reasons: wait.reasons.flatMap((r) =>
        translateWaitReason(
          r,
          issue,
          blockerByWorkId,
          options.hubWork?.holdLabels?.get(repository.repositoryId),
        ),
      ),
    });
  }
  return { linearMatches, linearExclusions };
}

export const bindingSummary = (
  binding: VerifiedBinding | null,
  instanceId: string,
) => ({
  mode: binding?.mode ?? ("unrecorded" as const),
  pinnedInstanceId:
    binding?.mode === "managed" ? binding.pinnedInstanceId : null,
  authorityGeneration: binding?.authorityGeneration ?? 0,
  boundToThisHub:
    binding?.mode === "managed" && binding.pinnedInstanceId === instanceId,
});

export function formatStates(setup: VerifiedLinearSetup) {
  return {
    claim: setup.claimState
      ? {
          id: setup.claimState.id,
          name: setup.claimState.name,
          type: setup.claimState.type,
        }
      : null,
    settle: setup.settleState
      ? {
          id: setup.settleState.id,
          name: setup.settleState.name,
          type: setup.settleState.type,
        }
      : null,
    assignee: setup.claimAssignee
      ? setup.claimAssignee.mode === "viewer"
        ? { configured: "viewer", id: null, displayName: null }
        : {
            configured: setup.claimAssignee.configured,
            id: setup.claimAssignee.id,
            displayName: setup.claimAssignee.displayName,
          }
      : null,
  };
}

export function printBindPlan(result: {
  readonly dryRun: boolean;
  readonly action: "activate" | "confirm" | "unchanged";
  readonly setup: VerifiedLinearSetup;
  readonly before: VerifiedBinding | null;
  readonly repoBinding: VerifiedBinding;
  readonly instanceId: string;
}) {
  const { dryRun, action, setup, before, repoBinding, instanceId } = result;
  const { mode, authorityGeneration: generation } = bindingSummary(
    before,
    instanceId,
  );
  const repo = `${setup.repository.owner}/${setup.repository.name}`;
  const header =
    action === "unchanged"
      ? `Linear team ${setup.team.key} (${setup.team.id}) is already bound to ${instanceId} at generation ${generation} (no change).`
      : dryRun
        ? `[dry-run] Would bind Linear team ${setup.team.key} (${setup.team.id}) -> ${repo}`
        : `Plan: bind Linear team ${setup.team.key} (${setup.team.id}) -> ${repo} to ${instanceId}`;
  console.log(header);
  console.log(
    `  organization: ${setup.organization.name} (${setup.organization.id})`,
  );
  console.log(
    `  repository:   ${repo} (id ${setup.repository.repositoryId}, binding ${repoBinding.mode})`,
  );
  if (setup.claimState)
    console.log(
      `  claim.state:  ${setup.claimState.name} (${setup.claimState.type})`,
    );
  if (setup.settleState)
    console.log(
      `  settleState:  ${setup.settleState.name} (${setup.settleState.type})`,
    );
  if (setup.claimAssignee)
    console.log(
      `  assignee:     ${
        setup.claimAssignee.mode === "viewer"
          ? "viewer (write token user; leave issues unassigned)"
          : `${setup.claimAssignee.displayName} (${setup.claimAssignee.configured})`
      }`,
    );
  if (!setup.publisherChecked)
    console.log(
      "  publisher:    not checked (pass --publisher <publisher.json> to verify claim/settle states and repository)",
    );
  console.log(
    `  binding:      ${mode}@${generation} -> ${
      action !== "unchanged"
        ? `managed(${instanceId})@${generation + 1}`
        : `managed(${instanceId})@${generation}`
    }`,
  );
}

export function emitJsonPlan(
  action: "activate" | "confirm" | "remove",
  instanceId: string,
  team: LinearTeamInfo,
  before: VerifiedBinding | null,
  repository?: string,
) {
  console.error(
    JSON.stringify({
      event: "bind-source.plan",
      action,
      instanceId,
      team,
      ...(repository === undefined ? {} : { repository }),
      before: bindingSummary(before, instanceId),
      plannedGeneration: (before?.authorityGeneration ?? 0) + 1,
    }),
  );
}

export function printRemovePlan(
  dryRun: boolean,
  action: "remove" | "unchanged",
  team: LinearTeamInfo,
  before: VerifiedBinding,
) {
  if (action === "unchanged") {
    console.log(
      `Linear team ${team.key} (${team.id}) is already unmanaged at generation ${before.authorityGeneration} (no change).`,
    );
    return;
  }
  const prefix = dryRun ? "[dry-run] Would remove" : "Plan: remove";
  console.log(
    `${prefix} Linear team ${team.key} (${team.id}) (${before.mode}@${before.authorityGeneration} -> unmanaged@${before.authorityGeneration + 1}).`,
  );
}

export function printCheckReport(
  instanceId: string,
  report: {
    readonly team: LinearTeamInfo;
    readonly repository: { readonly name: string };
    /** Set when the issue's labels choose among several repositories. */
    readonly repositories?: readonly {
      readonly name: string;
      readonly confirmed: boolean;
      readonly binding: string;
    }[];
    readonly publisherChecked: boolean;
    readonly binding: {
      readonly team: ReturnType<typeof bindingSummary>;
      readonly repository: ReturnType<typeof bindingSummary>;
    };
    readonly truncated: boolean;
    readonly hubOfferLimitations: string;
    readonly linearMatches: readonly {
      readonly identifier: string;
      readonly state: string;
      readonly title: string;
      readonly claimRefusals?: readonly {
        readonly kind: string;
        readonly detail: string;
      }[];
    }[];
    readonly linearExclusions: readonly {
      readonly identifier: string;
      readonly teamKey: string;
      readonly state: string;
      readonly reasons: readonly {
        readonly kind: string;
        readonly detail: string;
      }[];
    }[];
  },
) {
  console.log(
    `Check Linear team ${report.team.key} (${report.team.id}) -> ${report.repository.name} (read-only)`,
  );
  console.log(
    `  binding: team=${report.binding.team.mode}@${report.binding.team.authorityGeneration}, repository=${report.binding.repository.mode}@${report.binding.repository.authorityGeneration}`,
  );
  for (const { name, confirmed, binding } of report.repositories ?? [])
    console.log(
      `  mapped: ${name} (${confirmed ? "confirmed for the team" : "not confirmed for the team"}, repository ${binding})`,
    );
  if (!report.binding.team.boundToThisHub)
    console.log(
      `  note: team ${report.team.key} is not yet bound to ${instanceId}; a binding is required for Hub offers.`,
    );
  if (!report.binding.repository.boundToThisHub)
    console.log(
      `  note: repository ${report.repository.name} is not yet bound to ${instanceId}.`,
    );
  if (!report.publisherChecked)
    console.log(
      "  note: publisher.json was not checked (pass --publisher <file> to check claim.state, claim.assignee, and settleState).",
    );
  if (report.truncated)
    console.log(
      "  warning: issue listing hit the page limit; results are partial and some workspace issues were not inspected.",
    );
  console.log(report.hubOfferLimitations);
  console.log(`Matches in Linear (${report.linearMatches.length}):`);
  for (const item of report.linearMatches) {
    const claimNote =
      item.claimRefusals && item.claimRefusals.length > 0
        ? ` [claim refusal: ${item.claimRefusals.map((r) => `${r.kind}: ${r.detail}`).join("; ")}]`
        : "";
    console.log(
      `  + ${item.identifier} [${item.state}] ${item.title}${claimNote}`,
    );
  }
  console.log(`Excluded by Linear checks (${report.linearExclusions.length}):`);
  for (const item of report.linearExclusions) {
    const why = item.reasons.map((r) => `${r.kind}: ${r.detail}`).join("; ");
    console.log(
      `  - ${item.identifier} (${item.teamKey}) [${item.state}] ${why}`,
    );
  }
}
