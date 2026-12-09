/**
 * The model a launched pass runs on, for the outcome log's `ended` row, and
 * the route words a headless pass's command line carries.
 */
import { harnessOrDefault } from "../../shared/agent-harness/index.ts";
import type { AgentHarness } from "../../shared/agent-harness/port.ts";
import { isDrive, isInteractive } from "./launch-kind.ts";
import type { LaunchRecord } from "./launches.ts";

/** Model and effort of an admitted headless route. The account's default stands in for an absent route model or one on another provider; a malformed one stays on the command, where the pass's model resolution refuses it. */
export function headlessRoute(
  record: LaunchRecord,
  routed: boolean,
  parseProviderModel: AgentHarness["parseProviderModel"],
): { model: string | null; effort: string | null } {
  const account = record.provider;
  if (account !== undefined && parseProviderModel !== undefined) {
    const model = record.model;
    // Keep an OpenCode model's explicit variant. A route's separate effort
    // may only add a variant when the chosen model has none of its own.
    const route = model === null ? null : parseProviderModel(model);
    if (route?.provider === account.provider)
      return { model, effort: route.hasVariant ? null : record.effort };
    const malformed = route === null ? model : null;
    return { model: malformed ?? account.model ?? null, effort: null };
  }
  return {
    model: account?.model ?? (routed ? record.model : null),
    effort: routed ? record.effort : null,
  };
}

/** What the outcome log's `model` field says about a launch. */
export interface LaunchedModel {
  /** The model the pass's command line names; `null` when it names none. */
  model: string | null;
  /** `harness-default`: the command line names no model (the harness's own default, unless the host's `drive.pass_args` name one). Absent beside a model, and on a row written before this was recorded, where `null` means not recorded. */
  modelSource?: "harness-default";
}

/** The model a record's pass is launched on, whichever source chose it: its route, its stage tier or its provider account's own `model`. */
export function launchedModel(record: LaunchRecord): LaunchedModel {
  const harness = harnessOrDefault(record.vendor);
  let model: string | null;
  if (isDrive(record)) model = record.provider?.model ?? null;
  else if (isInteractive(record)) model = record.model;
  else {
    const routed =
      record.action === "pickup" ? record.batchStageRoute === true : true;
    model = headlessRoute(record, routed, harness.parseProviderModel).model;
  }
  return model === null ? { model, modelSource: "harness-default" } : { model };
}
