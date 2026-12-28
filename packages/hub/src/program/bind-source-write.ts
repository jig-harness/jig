// Scope: the write of `bind-source bind` for a Linear team in a registry: the
// first repository activates the binding, and each further one joins it.
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import {
  confirmsRepository,
  type TargetRepository,
  type TrackerBinding,
  withRepository,
} from "../core/source-bindings/mode-record.ts";
import { isRefusal } from "../core/source-bindings/refusals.ts";
import type { SourceBindings } from "../core/source-bindings/service.ts";
import type { TrackerSubject } from "../core/source-bindings/subjects.ts";
import {
  expectedTrackerBinding,
  type VerifiedLinearSetup,
} from "./bind-source-check.ts";
import { BindSourceError } from "./bind-source-client.ts";
import { targetOf } from "./sources-config.ts";

/** What a bind for the repository does to the binding found before it. */
export function plannedBind(
  before: VerifiedBinding | null,
  target: TargetRepository,
) {
  if (before?.mode !== "managed")
    return { bound: undefined, action: "activate" as const };
  const { trackerBinding: bound } = before;
  return {
    bound,
    action: confirmsRepository(bound, target)
      ? ("unchanged" as const)
      : ("confirm" as const),
  };
}

/** Bind the team for the repository, beside those it is bound for already. */
export async function writeBinding(options: {
  readonly service: SourceBindings;
  readonly subject: TrackerSubject;
  readonly instanceId: string;
  readonly generation: number;
  readonly bound: TrackerBinding | undefined;
  readonly setup: VerifiedLinearSetup;
  readonly tokenSetting: string;
}): Promise<VerifiedBinding> {
  const { service, subject, instanceId, generation, bound, setup } = options;
  const written = bound
    ? await service.transfer(subject, {
        fromInstanceId: instanceId,
        toInstanceId: instanceId,
        expectedGeneration: generation,
        drained: true,
        unresolvedSends: 0,
        trackerBinding: withRepository(bound, targetOf(setup.repository)),
      })
    : await service.activate(subject, {
        instanceId,
        authorityGeneration: generation + 1,
        unresolvedSends: 0,
        trackerBinding: expectedTrackerBinding(setup),
      });
  if (isRefusal(written))
    throw new BindSourceError(
      options.tokenSetting,
      `Could not activate Linear team binding (${written.code}); check ${options.tokenSetting} write permission.`,
    );
  return written;
}
