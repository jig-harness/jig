import { issueSourceKind } from "@jig/protocol/source-kind";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostPorts } from "./attempt.ts";
import type { Runner } from "./config.ts";
import { incompatibility, type Workflow } from "./harness.ts";
import type { DeclineReason } from "./hub.ts";
import { clip } from "./issue.ts";
import { NO_JIRA_FOLLOWUP, unsupportedSource } from "./linear-claim.ts";
import { ProgramFailed, ToolFailed } from "./process.ts";
import { harnessOf } from "./release-in-force.ts";
import { outsideRoute, REASON_LIMIT, type Route } from "./runner-choice.ts";
import type { AttemptRunners } from "./runners.ts";
import type { Seats } from "./seats.ts";
import type { Offer } from "./slot.ts";
import { availableTestPostgres } from "./test-postgres.ts";

export type Decline = {
  readonly reason: DeclineReason;
  readonly toolRetryAtMs?: number;
  /** What the answer means when no decline is recorded. `interrupted` sends
   * none: a pause came before the claim, and the offer stays open. */
  readonly legacy: "refused" | "no-runner" | "interrupted";
};

const UNAVAILABLE = "An eligible account is unavailable.";

export class OfferMismatch extends ProgramFailed {}

export function offerRefusals(
  {
    config,
    refuses,
    log,
    linear,
    jira,
    ledger,
    disk,
    testPostgresReady,
  }: HostPorts,
  seats: Seats,
  runners: AttemptRunners,
  place: (
    workId: string,
    reason?: string,
    untilMs?: number,
    eligible?: readonly string[],
  ) => boolean,
) {
  /** An issue whose tracker this build doesn't know, as the work itself or as
   * the issue that a merge settles. */
  function sourceRefusal(offer: Offer): Decline | undefined {
    const { target, workId } = offer;
    const issue =
      target.targetKind === "followup" ? target.issueWorkId : workId;
    const reason =
      issue &&
      (unsupportedSource(issue) ??
        (target.targetKind === "followup" && issueSourceKind(issue) === "jira"
          ? NO_JIRA_FOLLOWUP
          : undefined));
    return reason ? refuse(offer, "tool-mismatch", reason) : undefined;
  }

  function pickupRefusal(offer: Offer): Decline | undefined {
    if (offer.target.targetKind !== "pickup") return undefined;
    const kind = issueSourceKind(offer.workId);
    if (kind === "linear" && !linear)
      return refuse(
        offer,
        "tool-mismatch",
        "This host reads only GitHub issues for pickup",
      );
    if (kind === "jira" && !jira)
      return refuse(
        offer,
        "tool-mismatch",
        "This host has no settings for this issue's tracker",
      );
    const postgres = offer.target.testPostgres;
    if (
      postgres &&
      (!(testPostgresReady?.() ?? false) ||
        !availableTestPostgres(config).includes(postgres.major))
    )
      return refuse(
        offer,
        "workspace-unavailable",
        `This host cannot provide PostgreSQL ${postgres.major} for pickup tests`,
      );
    return undefined;
  }

  function unfit(offer: Offer, hasWorkflow: boolean): Decline | undefined {
    if (!ledger)
      return refuse(
        offer,
        "tool-mismatch",
        "This build cannot reserve a launch",
      );
    if (!hasWorkflow)
      return refuse(
        offer,
        "tool-mismatch",
        `This host does not take ${offer.actionKind} work`,
      );
    const pickup = sourceRefusal(offer) ?? pickupRefusal(offer);
    if (pickup !== undefined) return pickup;
    if (offer.contextBundles?.length)
      return refuse(
        offer,
        "bundle-unavailable",
        "This host has no context bundles",
      );
    if (offer.requiredConnectors?.length)
      return refuse(
        offer,
        "connector-unapproved",
        "This host has no approved connectors",
      );
    const checkout = config.repositories[offer.repo];
    if (!checkout || !existsSync(checkout))
      return refuse(
        offer,
        "workspace-unavailable",
        "No checkout of the repository is set up on this host",
      );
    const policy = refuses?.(offer);
    if (policy !== undefined) return refuse(offer, "policy-refused", policy);
    if (config.isPaused())
      return refuse(
        offer,
        "draining",
        disk.waiting().length
          ? "The disk refuses writes"
          : "The host is paused",
        "no-runner",
      );
    return undefined;
  }

  function refuse(
    { workId }: Offer,
    reason: DeclineReason,
    detail: string,
    legacy: Decline["legacy"] = "refused",
    toolRetryAtMs?: number,
  ): Decline {
    log("not-claimed", { workId, reason: detail });
    return {
      reason,
      legacy,
      ...(toolRetryAtMs === undefined ? {} : { toolRetryAtMs }),
    };
  }

  function unroutable(offer: Offer, error: ProgramFailed) {
    if (error instanceof ToolFailed) {
      log("not-claimed", { workId: offer.workId, reason: error.message });
      return "refused-for-now" as const;
    }
    place(offer.workId, clip(error.message, REASON_LIMIT));
    return refuse(
      offer,
      error instanceof OfferMismatch ? "tool-mismatch" : "policy-refused",
      error.message,
    );
  }

  /** Why every account that fits must wait. What the Hub keeps back is named
   * first: only the administrator's settings or a new day end that. */
  function accountWait(candidates: readonly Runner[], detail = UNAVAILABLE) {
    const capped = runners.spendCapOn(candidates);
    if (capped) return capped;
    const kept = runners.keptBackOf(candidates);
    return kept ? clip(`${kept}. ${detail}`, REASON_LIMIT) : detail;
  }

  function unavailableRunner(
    offer: Offer,
    wish: string | undefined,
    route: Route,
  ): Decline {
    const { workId } = offer;
    const detail = seats.explain(wish, route);
    const candidates = config.runners.filter(
      (runner) =>
        runner.weight !== 0 &&
        (wish === undefined || runner.name === wish) &&
        !outsideRoute(runner, route),
    );
    const untilMs = runners.capacityUntil(candidates);
    const hasRunner = candidates.some(runners.isUsable);
    const toolRetryAtMs = hasRunner
      ? Infinity
      : Math.min(
          ...candidates.map(
            (runner) => runners.toolRetryAt(runner) ?? Infinity,
          ),
        );
    // Account failures are remembered per runner even when another runner has room.
    const reason =
      candidates.length === 0
        ? "policy-refused"
        : hasRunner
          ? "no-capacity"
          : toolRetryAtMs !== Infinity
            ? "tool-mismatch"
            : "account-wall";
    const accounts =
      reason === "account-wall"
        ? candidates.map(({ name }) => name)
        : undefined;
    if (
      place(
        workId,
        accounts ? accountWait(candidates, detail) : detail,
        untilMs,
        accounts,
      ) &&
      detail
    )
      log("runner-unavailable", { workId, reason: detail });
    return {
      reason,
      legacy: "no-runner",
      ...(toolRetryAtMs === Infinity ? {} : { toolRetryAtMs }),
    };
  }

  async function checkHarness(
    offer: Offer,
    workflow: Workflow,
    runner: Runner,
    signIn: Readonly<Record<string, string>>,
  ): Promise<Decline | undefined> {
    const scratch = mkdtempSync(join(tmpdir(), "jig-probe-"));
    try {
      const problem = await incompatibility(
        harnessOf(config),
        scratch,
        workflow,
        signIn,
      );
      if (!problem) return undefined;
      if (problem.toolUnavailable) runners.learn(runner, problem);
      return refuse(
        offer,
        "tool-mismatch",
        problem.reason,
        "refused",
        runners.toolRetryAt(runner),
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  return { refuse, unfit, unroutable, unavailableRunner, checkHarness };
}
