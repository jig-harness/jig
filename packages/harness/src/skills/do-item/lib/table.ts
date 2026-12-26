// Scope: the scripts of the do-item skill, by the name a skill text calls them.
import { type Scripts, given } from "../../script.ts";

export const DO_ITEM: Scripts = {
  "changed-lines": async () =>
    given((await import("../changed-lines.ts")).main),
  determine_agent: async () =>
    given((await import("../determine_agent.ts")).main),
  determine_pickup_tier: async () =>
    given((await import("../determine_route.ts")).snapshotTier),
  determine_route: async () =>
    given((await import("../determine_route.ts")).main),
  determine_type: async () =>
    given((await import("../determine_type.ts")).main),
  "epic-sweep": async () => given((await import("../epic-sweep.ts")).main),
  get_issue: async () => given((await import("../get_issue.ts")).main),
  "intent-chain": async () => given((await import("../intent-chain.ts")).cli),
  "linked-pr": async () => given((await import("../linked-pr.ts")).main),
  list_comments: async () => given((await import("../list_comments.ts")).main),
  "pr-plan": async () => given((await import("../pr-plan.ts")).prPlanMain),
  "read-session": async () => given((await import("../read-session.ts")).main),
  reconcile_parent_status: async () =>
    given((await import("../reconcile_parent_status.ts")).main),
  "release-implementer-worktree": async () =>
    given((await import("../release-implementer-worktree.ts")).main),
  select_execution_issue: async () =>
    given((await import("../select_execution_issue.ts")).main),
  select_scout_finding: async () =>
    given((await import("../select_scout_finding.ts")).main),
  "size-check": async () =>
    given((await import("../size-check.ts")).sizeCheckMain),
  "size-distribution": async () =>
    given((await import("../size-distribution.ts")).sizeDistributionMain),
  tracker: async () => given((await import("../tracker.ts")).main),
  "write-footprint": async () =>
    given((await import("../write-footprint.ts")).main),
  // Shared: the review skill also runs it as a file of its own.
  "resolve-role": async () =>
    given(
      (await import("../../../../../../plugin/shared/pickup/resolve-role.ts"))
        .main,
    ),
};
