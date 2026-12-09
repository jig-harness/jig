/**
 * The model a launched pass runs on, for the outcome log's `ended` row, and
 * the route words a headless pass's command line carries.
 */
import { harnessOrDefault } from "../../shared/agent-harness/index.ts";
import type { AgentHarness } from "../../shared/agent-harness/port.ts";
import { isDrive, isInteractive } from "./launch-kind.ts";
import type { LaunchRecord, LaunchExit } from "./launches.ts";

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
  /** The model the pass's command line names, as that launch measured it; `null` when it names none, or when nothing measured it. A drive's model is the driver's own decision, so a drive whose exit recorded none reports `null` — not recorded — never a guess from its account. */
  model: string | null;
  /** `harness-default`: the command line names no model (the harness's own default, unless the host's `drive.pass_args` name one). Absent beside a model, and on a row written before this was recorded, where `null` means not recorded. */
  modelSource?: "harness-default";
}

/** A model the record or the launch's exit measured: a value, or the harness's own default. */
function measured(model: string | null): LaunchedModel {
  return model === null ? { model, modelSource: "harness-default" } : { model };
}

/**
 * The model a record's pass is launched on, whichever source chose it: the
 * exit the wrapper recorded, a route, or a stage tier. A drive's model is the
 * driver's own decision, which only its closing report — recorded on that
 * exit — can say; without one nothing measured it, so the drive reports
 * `null` for "not recorded" rather than the account's model. `exit` is that
 * launch's recorded exit, where the wrapper wrote one (`launches.ts`); absent
 * for a row from before the wrapper recorded it and for a launch whose model
 * it could not measure.
 */
export function launchedModel(
  record: LaunchRecord,
  exit?: Pick<LaunchExit, "model"> | null,
): LaunchedModel {
  if (exit?.model !== undefined) return measured(exit.model);
  if (isDrive(record)) {
    // The driver decides a drive's pass model and reports it in the closing
    // report the wrapper records on the exit. The record's own account model
    // does not say what the pass ran on, so without that report nothing
    // measured the choice: `null` means not recorded.
    return { model: null };
  }
  if (isInteractive(record)) return measured(record.model);
  const harness = harnessOrDefault(record.vendor);
  const routed =
    record.action === "pickup" ? record.batchStageRoute === true : true;
  const derived = headlessRoute(
    record,
    routed,
    harness.parseProviderModel,
  ).model;
  if (derived !== null) return measured(derived);
  // A registered harness may fill the command's model from a routing cell the
  // record does not hold, so an absent route model is not its default there.
  return harness.parseProviderModel === undefined
    ? measured(null)
    : { model: null };
}
