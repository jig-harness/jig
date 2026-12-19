/** Worktree opening and publication for the process runtime. */
import { realpathSync } from "node:fs";
import { holdHead } from "../../../gc/kinds/worktree-head-hold.ts";
import { holderOf } from "../../../gc/kinds/worktree-git.ts";
import { worktreeIdentity } from "../../../gc/kinds/worktree-proof.ts";
import { layeredConfig } from "../../../shared/consumer.ts";
import { processWorktreeIdle } from "../../../gc/process-worktrees.ts";
import { retireProcessWorktreeCompletions } from "./process-completions.ts";
import { isRecord } from "../../../shared/guards.ts";
import type { HolderPolicy } from "../../../shared/orca-workspace/holder.ts";
import { failed, ok, type Failure } from "../../../shared/outcome.ts";
import {
  captureIdentity,
  type ProcessIdentity,
} from "../../../shared/liveness.ts";
import type { ProtectCollision } from "../../../shared/process-worktree-collision.ts";
import { openProcessWorktree } from "../../../shared/process-worktree.ts";
import {
  localContext,
  withLimit,
} from "../../../shared/orca-workspace/runner.ts";
import { supervisedHook } from "../../../shared/orca-workspace/supervised-hook.ts";
import { treeDrivers } from "../../../skills/drive-pr/scripts/lib/state/tree-drivers.ts";
import { currentIso } from "../../../shared/time.ts";
import type { LaunchRecord } from "../launches.ts";
import { stateDb } from "../state.ts";
import type { DetachedCheckout, RepoTarget } from "../types.ts";
import { followupCheckout } from "./followup-checkout.ts";
import { replacementSetup } from "./replacement-setup.ts";
import { prepareReplacement } from "./superseded-head.ts";
import { resolvePullRequestHead } from "./orca-pr-head.ts";
import { detachedField } from "./port.ts";
import {
  marksIn,
  type ItemTarget,
  type NoticesTarget,
  type PullRequestTarget,
  type RuntimeReceipt,
} from "./port.ts";

type Target = ItemTarget | NoticesTarget | PullRequestTarget;

function reserve(
  repo: RepoTarget,
  target: Target,
  id: string,
  workspace: { id: string; path: string },
  identity: ProcessIdentity,
) {
  // Until the real launch is recorded, collection sees the tick which
  // reserved this checkout. If the tick declines the launch or dies, this
  // completed reservation protects the checkout until that process exits.
  const now = currentIso();
  const record: LaunchRecord = {
    version: 1,
    runtime: "process",
    id,
    token: "",
    action:
      "item" in target
        ? "pickup"
        : "notices" in target
          ? "steward"
          : target.purpose === "followup"
            ? "followup"
            : "rearm",
    repo: repo.slug,
    repoPath: repo.path,
    item: "item" in target ? target.item : null,
    pr: "pr" in target ? target.pr : null,
    account: "",
    vendor: "codex",
    configDir: "",
    wallBackoffMs: 0,
    facts: "worktree open reservation",
    createdAt: now,
    replaces: null,
    workspace,
    attempts: [],
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
  };
  try {
    stateDb()
      .query(
        `INSERT INTO process_worktree_completions (id, record, claim, exit)
       VALUES (?, ?, ?, ?)`,
      )
      .run(
        id,
        JSON.stringify(record),
        JSON.stringify({ ...identity, claimedAt: now }),
        JSON.stringify({ at: now, code: 0, signal: null }),
      );
    return ok(undefined);
  } catch (error) {
    return failed(
      "worktree-publication",
      "the worktree reservation could not be published",
      error,
    );
  }
}

function collisionBase(repo: RepoTarget): string | undefined {
  const config = layeredConfig(repo.path).values.repository;
  const base =
    isRecord(config) && typeof config.base_branch === "string"
      ? config.base_branch
      : repo.defaultBranch;
  return base ? `refs/remotes/origin/${base}` : undefined;
}

async function protectCollision(
  repository: string,
  path: string,
  checkedOut: string | null,
  admin: string,
): ReturnType<ProtectCollision> {
  const owner = await processWorktreeIdle(
    realpathSync(repository),
    { name: checkedOut ?? "HEAD", admin },
    true,
  );
  if (!owner.ok) return owner;
  const holders = await holderOf(path);
  if (holders.held !== false)
    return failed(
      "worktree-held",
      holders.held === null
        ? `process holders could not be verified: ${holders.unknown}`
        : "a process has the worktree open",
    );
  const identity = await worktreeIdentity(path);
  if (!identity.ok) return identity;
  if (
    identity.value.admin !== admin ||
    identity.value.name !== (checkedOut ?? "HEAD")
  )
    return failed(
      "worktree-changed",
      "the worktree identity changed during verification",
    );
  return holdHead(path, identity.value);
}

function refusedOpen(
  failure: Failure,
  branch: string,
  left: DetachedCheckout | undefined,
): RuntimeReceipt {
  const { code, cause } = failure;
  const collision =
    code === "worktree-collision" &&
    isRecord(cause) &&
    typeof cause.path === "string" &&
    typeof cause.why === "string"
      ? {
          busyHolder: {
            path: cause.path,
            branch,
            reasons: [cause.why],
            collision: true,
          },
        }
      : {};
  return {
    ok: false,
    detail: failure.reason,
    ...detachedField(left),
    ...collision,
  };
}

/** The branch and start proof to pass to the process checkout opener. */
async function checkoutPlan(
  host: ReturnType<typeof localContext>,
  path: string,
  target: Target,
  timeoutMs: number,
) {
  if ("item" in target) return ok({ branch: target.branch });
  if ("notices" in target) return ok({ branch: target.notices });
  if (target.purpose === "followup")
    return followupCheckout(path, target, timeoutMs);
  const expected = await resolvePullRequestHead(
    host,
    path,
    target.pr,
    target.head,
  );
  if (expected.ok && target.removed) {
    const refusal = prepareReplacement(
      host,
      path,
      target.head,
      expected.value,
      target.removed,
    );
    if (refusal !== null)
      return failed(
        refusal.structural ? "structural" : "refused",
        refusal.reason,
      );
    return ok({
      branch: target.head,
      expectedHead: expected.value,
      ...replacementSetup(host, target.head, expected.value, target.removed),
    });
  }
  return expected.ok
    ? ok({ branch: target.head, expectedHead: expected.value })
    : expected;
}

export async function processOpen(
  repo: RepoTarget,
  target: Target,
  timeoutMs: number,
  holders?: HolderPolicy,
): Promise<RuntimeReceipt> {
  const launch = marksIn(target.dispatched.mark)[0]?.launch;
  if (launch == null)
    return { ok: false, detail: "a process worktree needs a launch record" };
  const host = withLimit(
    localContext(() => undefined),
    timeoutMs,
  );
  const identity = await captureIdentity();
  if (!identity.ok) return { ok: false, detail: identity.failure.reason };
  const checkout = await checkoutPlan(host, repo.path, target, timeoutMs);
  if (!checkout.ok)
    return {
      ok: false,
      detail: checkout.failure.reason,
      ...(checkout.failure.code === "structural" ? { structural: true } : {}),
    };
  let left: DetachedCheckout | undefined;
  const opened = await openProcessWorktree(
    {
      host,
      runHook: supervisedHook,
      drivers: treeDrivers,
      // The policy reaches only a pull request's open, the one a rescue comment reports on.
      ...(holders === undefined || !("pr" in target) ? {} : { holders }),
    },
    {
      repository: repo.path,
      ...checkout.value,
      launch,
      protectCollision: (path, checkedOut, admin) =>
        protectCollision(repo.path, path, checkedOut, admin),
      collisionBase: () => collisionBase(repo),
      retireCollision: (path) =>
        retireProcessWorktreeCompletions(path, realpathSync(repo.path)),
      onDetached: (holder) => {
        left = holder;
      },
      reserve: (worktree) =>
        reserve(repo, target, launch, worktree, identity.value),
    },
    () => ok(undefined),
  );
  if (!opened.ok)
    return refusedOpen(opened.failure, checkout.value.branch, left);
  const { worktree, reattached, hookRan, detached } = opened.value;
  return {
    ok: true,
    workspace: {
      id: worktree.id,
      path: worktree.path,
      branch: worktree.branch,
    },
    detail: `${reattached ? "reattached" : "opened"} ${worktree.path}${hookRan ? ", create hook ran" : ""}`,
    ...detachedField(detached),
  };
}
