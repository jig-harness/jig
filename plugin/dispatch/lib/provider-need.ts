/**
 * The need the tick shows when ready work has no account on this host that its
 * repository's provider allow list admits (`shared/machine-file/provider-allow.ts`).
 */
import type { MachineAccount } from "../../shared/machine-file/config.ts";
import type { ServedStage } from "../../shared/machine-file/stages.ts";
import { servesLaunch, type Tier } from "../../shared/machine-file/tiers.ts";
import {
  type AllowList,
  DEFAULT_ALLOWED_PROVIDERS,
  providerRefusal,
} from "../../shared/machine-file/provider-allow.ts";
import type { RepoReport } from "./types.ts";

/** One ready stage (and pickup complexity tier, when narrowed) to check against allowed providers. */
type ReadyWork = ServedStage | { stage: ServedStage; tier?: Tier };

/** Why ready work has no account on this host that its repository admits. */
function noAllowedProvider(
  accounts: readonly MachineAccount[],
  allow: AllowList,
  stages: readonly ReadyWork[],
): string | null {
  if (allow.unread === true) return null;
  const blocked =
    accounts.length === 0 ||
    stages.some((item) => {
      const stage = typeof item === "string" ? item : item.stage;
      const tier = typeof item === "string" ? undefined : item.tier;
      const serving = accounts.filter((account) =>
        servesLaunch(account, stage, tier),
      );
      return (
        serving.length > 0 &&
        serving.every((account) => providerRefusal(account, allow) !== null)
      );
    });
  if (!blocked) return null;
  const allowed =
    allow.providers === null
      ? `[${DEFAULT_ALLOWED_PROVIDERS.join(", ")}] for subscription accounts only`
      : `[${allow.providers.join(", ")}]`;
  return `${allow.repo} has ready work, but no account on this host matches its allowed providers ${allowed}.`;
}

/** Show at most one need for all ready work blocked by the repository's list. */
export function addProviderNeed(
  report: RepoReport,
  accounts: readonly MachineAccount[],
  repo: string,
  providers: AllowList["providers"] | undefined,
  stages: readonly ReadyWork[],
): void {
  if (
    stages.length === 0 ||
    report.actions.some((action) => action.cause === "no-allowed-provider")
  )
    return;
  const reason = noAllowedProvider(
    accounts,
    {
      repo,
      providers: providers ?? null,
    },
    stages,
  );
  if (reason === null) return;
  report.actions.push({
    stage: "notify",
    cause: "no-allowed-provider",
    target: repo,
    record: "runtime",
    reason,
    evidence: {
      title: "No account matches the repository's allowed providers",
    },
  });
}
