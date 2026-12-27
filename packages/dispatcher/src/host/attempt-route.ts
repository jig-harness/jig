import type { LaunchTarget } from "@jig/protocol/contract";
import type { HostPorts, LaunchLedger } from "./attempt.ts";
import { OfferMismatch } from "./attempt-refusal.ts";
import type { Runner } from "./config.ts";
import { readIssueFields } from "./issue.ts";
import { trackerKind } from "./linear-claim.ts";
import { tierOf } from "./pickup-tier.ts";
import { ProgramFailed } from "./process.ts";
import { outsideRoute, type Route, stageOf } from "./runner-choice.ts";
import type { Seat } from "./seats.ts";
import type { Offer } from "./slot.ts";
import { type issueReads, reviewTierReads } from "./workspace.ts";

/** A label of an issue that names the runner of its attempts. */
const NAMES_RUNNER = "runner:";

function checkPinnedRunner(
  runners: readonly Runner[],
  wish: string,
  route: Route,
) {
  const runner = runners.find((candidate) => candidate.name === wish);
  if (!runner) throw new OfferMismatch(`This host has no runner named ${wish}`);
  const reason = outsideRoute(runner, route);
  if (reason) throw new ProgramFailed(`The issue pins ${wish}, but ${reason}`);
}

/** Calculate the runner constraints for an offer before reserving a seat. */
export function offerRoutes(
  { config, linear }: Pick<HostPorts, "config" | "linear">,
  readGithubIssue: ReturnType<typeof issueReads>,
  limits: { signal: AbortSignal; timeoutMs: number },
) {
  const readReviewTier = reviewTierReads(config);
  /** A changed issue is a new offer, with its own pickup route. */
  const wishes = new Map<string, { wish: string | undefined; route: Route }>();

  /** Select from the issue's pickup facts or the size of the offered PR diff. */
  return async function wishOf({
    offerId,
    workId,
    repo,
    target,
    actionKind,
    allowedProviders,
  }: Offer): Promise<{ wish: string | undefined; route: Route }> {
    const route = {
      stage: stageOf(target.targetKind, actionKind),
      repo,
      ...(allowedProviders ? { allowedProviders } : {}),
    };
    const usesTiers = config.runners.some(({ tiers }) => tiers !== undefined);
    if (target.targetKind === "pr-branch") {
      const tier = await readReviewTier(repo, target, limits);
      return { wish: undefined, route: tier ? { ...route, tier } : route };
    }
    if (target.targetKind !== "pickup") return { wish: undefined, route };
    const previous = wishes.get(offerId);
    if (previous) return previous;
    const tracker = trackerKind(workId) === "linear" ? linear : undefined;
    const source = tracker
      ? await tracker
          .readIssue(workId, repo, limits, { openOnly: true })
          .then((issue) => ({ issue, labels: issue.labels, nativeType: null }))
      : await readGithubIssue(repo, target, limits);
    const { issue, labels, nativeType } = source;
    const named = labels
      .filter((label) => label.startsWith(NAMES_RUNNER))
      .map((label) => label.slice(NAMES_RUNNER.length));
    const [wish] = named;
    if (named.length > 1)
      throw new ProgramFailed("The issue names more than one runner");
    const tier = usesTiers
      ? await tierOf(
          config,
          repo,
          target.baseSha,
          { ...issue, labels: [...labels], nativeType },
          () =>
            tracker
              ? Promise.resolve({})
              : readIssueFields(config.gh, repo, target.itemId, limits),
          limits.signal,
        )
      : undefined;
    const pickup = tier ? { ...route, tier } : route;
    if (wish !== undefined) checkPinnedRunner(config.runners, wish, pickup);
    const result = { wish, route: pickup };
    wishes.set(offerId, result);
    return result;
  };
}

const DEFAULT_SUPPLIERS = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: "custom",
};

/** Record the launch selection without retaining the endpoint or sign-in. */
export function launchSelection(
  seat: Seat,
  signIn: Readonly<Record<string, string>>,
  briefProfile?: string,
): Pick<LaunchTarget, "model" | "route" | "runnerChoice"> {
  const { name, kind, model, effort, supplier, account, metered } =
    seat.runner();
  const { tier } = seat.route;
  const runnerChoice = seat.reason();
  const custom = signIn.ANTHROPIC_BASE_URL || signIn.OPENCODE_BASE_URL;
  return {
    model,
    ...(runnerChoice ? { runnerChoice } : {}),
    route: {
      runner: name,
      ...(account === undefined ? {} : { account: account.name }),
      ...(metered ? { metered } : {}),
      ...(effort === undefined ? {} : { effort }),
      ...(tier === undefined ? {} : { tier }),
      supplier: supplier ?? (custom ? "custom" : DEFAULT_SUPPLIERS[kind]),
      ...(briefProfile === undefined ? {} : { briefProfile }),
    },
  };
}

/** How long a runner waits for a Hub that knows no spend caps. */
const NO_CAPS_MS = 3_600_000;

/** Why the runner's account may not start a launch now, and for how long, when
 * its spend cap is what kept the launch from starting. */
export function spendWait(
  outcome: Awaited<ReturnType<LaunchLedger["perform"]>>,
  { metered }: Runner,
): { reason: string; retryMs?: number } | undefined {
  if (outcome.state !== "not-started") return undefined;
  const { code, reason, retryMs } = outcome;
  if (code === "budget-exhausted")
    return {
      reason: reason ?? "The account has no budget left",
      ...(retryMs === undefined ? {} : { retryMs }),
    };
  return metered && code === "invalid-request"
    ? {
        reason: "The Hub cannot hold this metered account to a spend cap",
        retryMs: NO_CAPS_MS,
      }
    : undefined;
}

/** The attempts whose Hub refused the route. */
const withoutRoute = new WeakSet<object>();
const withoutAccount = new WeakSet<object>();

/** Retry with the fields an older Hub understands. The next attempt tries
 * the complete route again in case the Hub has been upgraded. A metered launch
 * never retries with less: without its route no Hub could hold it to a cap. */
export function routedLaunch(
  ledger: LaunchLedger,
  attempt: object,
): Pick<LaunchLedger, "perform"> {
  return {
    async perform(lease, effect, ...steps) {
      const { route, ...target } = effect.target;
      if (route?.metered) return await ledger.perform(lease, effect, ...steps);
      if (route && !withoutRoute.has(attempt)) {
        const { account, ...earlierRoute } = route;
        if (account !== undefined && !withoutAccount.has(attempt)) {
          const outcome = await ledger.perform(lease, effect, ...steps);
          if (
            outcome.state !== "not-started" ||
            outcome.code !== "invalid-request"
          )
            return outcome;
          withoutAccount.add(attempt);
        }
        const outcome = await ledger.perform(
          lease,
          { ...effect, target: { ...target, route: earlierRoute } },
          ...steps,
        );
        if (
          outcome.state !== "not-started" ||
          outcome.code !== "invalid-request"
        )
          return outcome;
        withoutRoute.add(attempt);
      }
      return await ledger.perform(lease, { ...effect, target }, ...steps);
    },
  };
}
