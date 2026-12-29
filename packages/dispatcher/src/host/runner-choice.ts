// The runner's kind of work, tier and share are independent of its sign-in.
import type { AllowedProviders } from "@jig/protocol/contract";
import { dispatchProvider } from "./dispatch-provider.ts";
import { writeIfTaken } from "../disk-refusal.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { Runner, RunnerStage, RunnerTier } from "./config.ts";
import { clip } from "./issue.ts";
import { runnerModelTier, scoutPickupRefusal } from "./runner-model.ts";

/** Work shows a sentence whole or not at all, beside when the offer ends. */
export const REASON_LIMIT = 180;

export interface Route {
  readonly stage: RunnerStage;
  readonly tier?: RunnerTier;
  /** The repository of the work, as `owner/name`. */
  readonly repo?: string;
  readonly allowedProviders?: AllowedProviders;
}

export function stageOf(targetKind: string, actionKind: string): RunnerStage {
  if (targetKind === "pickup" || targetKind === "followup") return targetKind;
  return actionKind === "review.respond" ? "review" : "repair";
}

export function choiceReason(
  runner: Runner | undefined,
  route: Route,
  decision: string,
  passed: readonly string[],
): string {
  const work = route.tier ? `${route.tier} ${route.stage}` : route.stage;
  if (!runner)
    return clip(
      `No agent is available for ${work}${passed.length ? ` because ${passed.join(", ")}` : ""}.`,
      REASON_LIMIT,
      "….",
    );
  const start = `Chose ${runner.name} for ${work} ${decision}`;
  if (!passed.length) return `${start}.`;
  const reason = `${start} (${passed.join(", ")}).`;
  return reason.length <= 128 ? reason : `${reason.slice(0, 125)}…).`;
}

export function routingEnabled(runner: Runner): boolean {
  return (
    runnerModelTier(runner) === "scout" ||
    [
      runner.stages,
      runner.tiers,
      runner.stageCaps,
      runner.weight,
      runner.repositories,
      runner.repositoryStages,
    ].some((field) => field !== undefined)
  );
}

function providerDenial(runner: Runner, allowedProviders?: AllowedProviders) {
  if (!allowedProviders) return undefined;
  const provider = dispatchProvider(runner);
  return allowedProviders.includes(provider)
    ? undefined
    : `dispatch.allowed_providers excludes ${provider} for ${runner.name}`;
}

export function outsideRoute(
  runner: Runner,
  { stage, tier, repo, allowedProviders }: Route,
) {
  const denial = providerDenial(runner, allowedProviders);
  if (denial) return denial;
  if (repo !== undefined && runner.repositories?.includes(repo) === false)
    return `${runner.name} does not serve ${repo}`;
  const inRepo =
    repo === undefined ? undefined : runner.repositoryStages?.[repo];
  const stages = inRepo ?? runner.stages;
  if (stages && !stages.includes(stage))
    return `${runner.name} does not serve ${stage}${inRepo ? ` in ${repo}` : ""}`;
  if (stage === "pickup" && runnerModelTier(runner) === "scout")
    return scoutPickupRefusal(runner);
  if (tier && runner.tiers && !runner.tiers.includes(tier))
    return `${runner.name} does not serve ${tier} ${stage}s`;
  if (runner.weight === 0) return `${runner.name} has weight 0`;
  return undefined;
}

/** The turns that an earlier process left. Those that cannot be read start
 * anew: they only share work out, so they must not keep the host from it. */
function savedCredits(file: string | undefined): Map<string, number> {
  const text = file && readPrivate(file);
  if (!text) return new Map();
  try {
    const saved: unknown = JSON.parse(text);
    return new Map(
      Object.entries(saved ?? {}).filter(([, credit]) =>
        Number.isFinite(credit),
      ),
    );
  } catch (error) {
    if (error instanceof SyntaxError) return new Map();
    throw error;
  }
}

/** Smooth weighted turns: each eligible runner earns its weight, and the
 * chosen runner spends the total. An unavailable runner earns nothing. */
export function runnerTurn(file?: string) {
  const credits = savedCredits(file);
  const pending = new Map<string, number>();
  const weight = (runner: Runner) => runner.weight ?? 1;
  const totalOf = (eligible: readonly Runner[]) =>
    eligible.reduce((sum, runner) => sum + weight(runner), 0);
  const credit = (runner: Runner) => credits.get(runner.name) ?? 0;
  return {
    reserve(runner: Runner, change: 1 | -1) {
      pending.set(runner.name, (pending.get(runner.name) ?? 0) + change);
    },
    started(chosen: Runner, eligible: readonly Runner[]) {
      const total = totalOf(eligible);
      for (const runner of eligible)
        credits.set(
          runner.name,
          credit(runner) + weight(runner) - (runner === chosen ? total : 0),
        );
      if (file)
        writeIfTaken(() =>
          writePrivate(file, JSON.stringify(Object.fromEntries(credits))),
        );
    },
    choose(eligible: readonly Runner[]) {
      const total = totalOf(eligible);
      const score = (runner: Runner) =>
        credit(runner) +
        weight(runner) -
        (pending.get(runner.name) ?? 0) * total;
      return eligible.reduce<Runner | undefined>(
        (best, runner) =>
          !best || score(runner) > score(best) ? runner : best,
        undefined,
      );
    },
  };
}
