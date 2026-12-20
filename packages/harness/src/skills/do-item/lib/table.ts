// Scope: the scripts of the do-item skill, by the name a skill text calls them.
import { type Scripts, taking } from "../../script.ts";

export const DO_ITEM: Scripts = {
  "changed-lines": async () =>
    taking((await import("../changed-lines.ts")).main),
  determine_agent: async () =>
    taking((await import("../determine_agent.ts")).main),
  determine_route: async () =>
    taking((await import("../determine_route.ts")).main),
  determine_type: async () =>
    taking((await import("../determine_type.ts")).main),
  "epic-sweep": async () => taking((await import("../epic-sweep.ts")).main),
  get_issue: async () => taking((await import("../get_issue.ts")).main),
  "intent-chain": async () => taking((await import("../intent-chain.ts")).cli),
  "linked-pr": async () => taking((await import("../linked-pr.ts")).main),
  list_comments: async () => taking((await import("../list_comments.ts")).main),
  "pr-plan": async () => taking((await import("../pr-plan.ts")).main),
  "read-session": async () => taking((await import("../read-session.ts")).main),
  reconcile_parent_status: async () =>
    taking((await import("../reconcile_parent_status.ts")).main),
  "release-implementer-worktree": async () =>
    taking((await import("../release-implementer-worktree.ts")).main),
  select_execution_issue: async () =>
    taking((await import("../select_execution_issue.ts")).main),
  select_scout_finding: async () =>
    taking((await import("../select_scout_finding.ts")).main),
  tracker: async () => taking((await import("../tracker.ts")).main),
  "write-footprint": async () =>
    taking((await import("../write-footprint.ts")).main),
  // Shared: the review skill also runs it as a file of its own.
  "resolve-role": async () =>
    taking(
      (await import("../../../../../../plugin/shared/pickup/resolve-role.ts"))
        .main,
    ),
};
