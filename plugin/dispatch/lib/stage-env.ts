/**
 * The environment the run wrapper gives the stage process it starts: its
 * launch, and the session the launch record minted for the harness.
 */
import { DRIVER_REPORT_VARIABLE } from "../../shared/driver-report.ts";
import {
  LAUNCH_VARIABLE,
  SESSION_VARIABLE,
} from "../../shared/launched-session.ts";
import { withoutRunTabMarker } from "../../shared/orca-tabs.ts";
import { RESOLVED_PARKS_PR_ENV } from "../../skills/drive-pr/scripts/lib/driver/rearm.ts";
import { NO_BACKGROUND_TASKS } from "../../skills/drive-pr/scripts/lib/pass-command.ts";
import { ROUTING_STAGE_ENV } from "../../skills/drive-pr/scripts/lib/pass-model.ts";
import { isDrive, type LaunchRecord } from "./launches.ts";
import { ownPass } from "./pass-startup.ts";
import * as providerLaunch from "./provider-launch.ts";
import { driverReportFile } from "./run-report.ts";

/** Only a launch bound to a person's re-arm request can clear resolved parks. */
function resolvedParkPr(record: LaunchRecord): string {
  if (
    record.action !== "rearm" ||
    record.rearmLabel == null ||
    typeof record.rearmRequestId !== "number"
  )
    return "";
  return String(record.pr);
}

/**
 * The stage's environment before any per-launch forwarder overlay. The tab's
 * own command is the wrapper, which the stage is not: it is a session the line
 * started, named by its launch record and, for a harness that mints one, by the
 * session its record minted. A pass of its own starts no background task, as
 * a drive's passes do.
 */
export function buildStageEnv(
  id: string,
  record: LaunchRecord,
  endpoint?: string,
): Record<string, string> {
  const inherited = withoutRunTabMarker(
    providerLaunch.stageEnvironment(process.env, record, endpoint),
  );
  // A stage carries the session its own record minted, never one it
  // inherited: a launch started inside another must not hand on the outer
  // session.
  delete inherited[SESSION_VARIABLE];
  delete inherited.CLAUDE_CODE_SESSION_ID;
  delete inherited.CODEX_THREAD_ID;
  const sessionId = (record.sessionId ?? "").trim();
  return {
    ...inherited,
    ...(ownPass(record) ? NO_BACKGROUND_TASKS : {}),
    [LAUNCH_VARIABLE]: id,
    ...(sessionId === "" ? {} : { [SESSION_VARIABLE]: sessionId }),
    [RESOLVED_PARKS_PR_ENV]: resolvedParkPr(record),
    // A drive the line starts is the rearm stage's: its passes read that row
    // of routing.stages.
    ...(isDrive(record)
      ? {
          [ROUTING_STAGE_ENV]: "rearm",
          [DRIVER_REPORT_VARIABLE]: driverReportFile(id),
        }
      : {}),
    JIG_OUTBOUND_CALLER: `pass:${record.action}:${record.id}`,
  };
}
