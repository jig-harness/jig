/**
 * The exports that only the source of a child program names, or a check that
 * reads a module's exports by name. Neither the type checker nor the
 * unused-code check sees such a use, so the test that
 * spawns the child is the only one to see a renamed export; importing each one
 * here makes both checks see them.
 */
import { expect, test } from "bun:test";
import {
  CI_INFRA_PERSISTED_EXIT,
  CI_REPAIR_SPENT_EXIT,
  installDriverLifecycle,
  installStopControls,
  PASS_PERMISSION_REQUIRED_EXIT,
  SINGLE_INSTANCE_LOCK_EXIT,
  STALLED_EXIT,
  TAKEN_OVER_EXIT,
  UNSUPPORTED_CLI_EXIT,
  WORKTREE_UNCLEAN_EXIT,
} from "../../../packages/harness/src/skills/drive-pr/drive.ts";
import { ensureContextIgnored } from "../../../packages/harness/src/skills/drive-pr/lib/context-ignore.ts";
import {
  liveConvergedCi,
  parkConvergedCi,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/converged-ci-live.ts";
import { possibleHostDrivers } from "../../../packages/harness/src/skills/drive-pr/lib/driver/host-drivers.ts";
import {
  claimDrive,
  LEDGER_RENEW_MS,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/ledger.ts";
import { clearDeadlineRetries } from "../../../packages/harness/src/skills/drive-pr/lib/driver/restart.ts";
import { recordStallOutcome } from "../../../packages/harness/src/skills/drive-pr/lib/driver/round-budget.ts";
import { TAKEOVER_AUTHORITY_UNREADABLE } from "../../../packages/harness/src/skills/drive-pr/lib/driver/takeover-check.ts";
import { overlayContext } from "../../../packages/harness/src/skills/drive-pr/lib/fleet-health-config.ts";
import { stateRoot } from "../../../packages/harness/src/skills/drive-pr/lib/state/store.ts";
import { durableAutonomy } from "../../../packages/harness/src/skills/drive-pr/loop-metrics.ts";
import {
  reviewedShaFrom,
  reviewerSticky,
  SHA_MARKER,
  STICKY_MARKER,
} from "../../../packages/harness/src/skills/drive-pr/summary-findings.ts";

test("what is used by name alone is exported", () => {
  const exported = {
    CI_INFRA_PERSISTED_EXIT,
    CI_REPAIR_SPENT_EXIT,
    PASS_PERMISSION_REQUIRED_EXIT,
    SINGLE_INSTANCE_LOCK_EXIT,
    STALLED_EXIT,
    TAKEN_OVER_EXIT,
    UNSUPPORTED_CLI_EXIT,
    WORKTREE_UNCLEAN_EXIT,
    LEDGER_RENEW_MS,
    SHA_MARKER,
    STICKY_MARKER,
    TAKEOVER_AUTHORITY_UNREADABLE,
    claimDrive,
    clearDeadlineRetries,
    durableAutonomy,
    ensureContextIgnored,
    installDriverLifecycle,
    installStopControls,
    liveConvergedCi,
    overlayContext,
    parkConvergedCi,
    possibleHostDrivers,
    recordStallOutcome,
    reviewedShaFrom,
    reviewerSticky,
    stateRoot,
  };
  expect(
    Object.entries(exported).filter(([, value]) => value === undefined),
  ).toEqual([]);
});
