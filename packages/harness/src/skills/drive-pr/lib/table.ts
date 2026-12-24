// Scope: drive-pr's scripts by the names its skill text calls them, each
// loaded when it is asked for. The last two are no script of the skill text:
// they are the parts of shared modules that a drive starts as a process.
import type { Scripts } from "../../script.ts";

export const DRIVE_PR: Scripts = {
  "announce-merge-ready": async () =>
    (await import("../announce-merge-ready.ts")).main,
  "answer-summary-finding": async () =>
    (await import("../answer-summary-finding.ts")).main,
  "arm-drive": async () => (await import("../arm-drive.ts")).runArmDrive,
  "assert-post-allowed": async () =>
    (await import("../assert-post-allowed.ts")).main,
  "attach-pr": async () => (await import("../attach-pr.ts")).main,
  "base-sync": async () => (await import("../base-sync.ts")).main,
  "capture-intent-chain": async () =>
    (await import("../capture-intent-chain.ts")).main,
  "ci-hold": async () => (await import("../ci-hold.ts")).main,
  "commit-prefix": async () => (await import("../commit-prefix.ts")).main,
  "defect-escape": async () => (await import("../defect-escape.ts")).main,
  "dependency-install": async () =>
    (await import("../dependency-install.ts")).main,
  "drive-local": async () =>
    (await import("../drive-local.ts")).executeDriveLocal,
  "driver-presence": async () => {
    const { main } = await import("../driver-presence.ts");
    return () => main(process.argv.slice(2));
  },
  "drives-read-only": async () => {
    const { main } = await import("../drives-read-only.ts");
    return () => main(process.argv.slice(2));
  },
  "drive-state": async () => (await import("../drive-state.ts")).main,
  "drive-status": async () =>
    (await import("../drive-status.ts")).executeDriveStatus,
  drives: async () => {
    const { runDrives } = await import("../drives.ts");
    return () => runDrives(process.argv.slice(2));
  },
  drive: async () => (await import("../drive.ts")).driveMain,
  "finish-round": async () => (await import("../finish-round.ts")).main,
  "fleet-health": async () => (await import("../fleet-health.ts")).main,
  "foreground-wait": async () => (await import("../foreground-wait.ts")).main,
  "fractal-metrics": async () => (await import("../fractal-metrics.ts")).main,
  "growth-replay": async () =>
    (await import("../growth-replay.ts")).executeGrowthReplay,
  "guarded-push": async () => (await import("../guarded-push.ts")).main,
  "loop-metrics": async () =>
    (await import("../loop-metrics.ts")).executeLoopMetrics,
  mailbox: async () => (await import("../mailbox.ts")).main,
  "mark-ready": async () => (await import("../mark-ready.ts")).executeMarkReady,
  portable: async () => (await import("../portable.ts")).main,
  "provisional-reply": async () =>
    (await import("../provisional-reply.ts")).main,
  "push-hold-recheck": async () =>
    (await import("../push-hold-recheck.ts")).main,
  "reap-state": async () => {
    const { reapStateMain } = await import("../reap-state.ts");
    return () => reapStateMain(process.argv.slice(2));
  },
  "reconcile-replied-threads": async () =>
    (await import("../reconcile-replied-threads.ts"))
      .executeReconcileRepliedThreads,
  "recover-ledger": async () => (await import("../recover-ledger.ts")).main,
  "release-sessionless-lease": async () =>
    (await import("../release-sessionless-lease.ts")).main,
  "resolve-held-thread": async () =>
    (await import("../resolve-held-thread.ts")).main,
  "review-head": async () => (await import("../review-head.ts")).main,
  "round-plan": async () => (await import("../round-plan.ts")).main,
  "round-report": async () => {
    const { main } = await import("../round-report.ts");
    return () => main(process.argv.slice(2));
  },
  "round-task": async () => (await import("../round-task.ts")).main,
  "self-inflicted": async () => (await import("../self-inflicted.ts")).main,
  "summary-findings": async () =>
    (await import("../summary-findings.ts")).executeSummaryFindings,
  "time-left": async () => {
    const { main } = await import("../time-left.ts");
    return () => main(process.argv.slice(2));
  },
  "triage-thread": async () => (await import("../triage-thread.ts")).main,
  "verification-fit": async () => (await import("../verification-fit.ts")).main,
  "workspace-pr-link": async () =>
    (await import("../workspace-pr-link.ts")).main,
  "orca-tabs": async () =>
    (await import("../../../shared/orca-tabs.ts")).closerMain,
  "pass-guard": async () => {
    const { runShimMain } = await import("../../../shared/drive-pass-shim.ts");
    return () => runShimMain(process.argv.slice(2));
  },
};
