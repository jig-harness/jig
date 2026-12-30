// Scope: build the reader of the configured Jira site: how its token is sent,
// how Jira names the end of a spent quota, and whether Jira still answers it.
import { randomUUID } from "node:crypto";
import type { HttpOptions, QuotaReset } from "../adapters/sources/http.ts";
import { createRestTransport } from "../adapters/sources/rest-transport.ts";
import type { GovernedDependencies } from "../core/governed-call.ts";
import {
  createJiraReader,
  createJiraStartCheck,
  JIRA_PROFILE_PATH,
} from "../intake/jira-reader.ts";
import { createLinearIssueLister } from "../intake/linear-listing.ts";
import type { IssueLister, SourceScope } from "../intake/index.ts";
import type { ClaimRules } from "../storage/claim-item.ts";
import type { TrackerIssueSource } from "./issue-offers.ts";
import { followJiraAccess } from "./jira-access.ts";
import { jiraKeys } from "./source-breakers.ts";
import {
  jiraBase,
  jiraInstanceId,
  type SourcesConfig,
  teamTargets,
} from "./sources-config.ts";
import { trackerShares } from "./tracker-shares.ts";

/** Jira's longest quota window is an hour. An end it names beyond that is not
 * believed: the Hub asks again after an hour. */
const LONGEST_WAIT_MS = 3_600_000;

/** Every reason for a refusal sends the end of its window as an ISO time. */
const jiraQuotaReset: QuotaReset = (headers) => {
  const reset = headers.get("x-ratelimit-reset");
  return reset === null ? null : Temporal.Instant.from(reset).epochMilliseconds;
};

/** What a Hub without a Jira site reads from one. */
const NO_SITE = {
  readers: [],
  issues: undefined,
  lister: () => undefined,
  checks: [],
} as const;

/** Lists at once when the file holds another token than at the last listing:
 * until Jira has answered a search with it, no issue is offered. A token that
 * Jira refuses is so tried once, and then at the usual times. */
function listedPerToken(
  lister: IssueLister,
  tokenNow: () => string | undefined,
): IssueLister {
  let listedWith: string | undefined;
  return {
    list(projectId, signal) {
      listedWith = tokenNow();
      return lister.list(projectId, signal);
    },
    isDue: () => tokenNow() !== listedWith,
  };
}

export function buildJiraSource({
  http,
  governed,
  scope,
  config,
  token,
  listedValues,
}: {
  readonly http: HttpOptions;
  readonly governed: GovernedDependencies;
  readonly scope: SourceScope;
  readonly config: SourcesConfig;
  /** What reads a token file. A look at one without a token reports nothing. */
  readonly token: (
    tokenFile: string,
    isLook?: boolean,
  ) => () => string | undefined;
  /** Without it no priority that the site named itself is kept. */
  readonly listedValues?: ClaimRules["listedValues"];
}) {
  const { jira } = config;
  if (!jira) return NO_SITE;
  const keys = jiraKeys(jira);
  const { limit, background, delivery, polling } = trackerShares(jira);
  const base = jiraBase(jira);
  const sourceInstanceId = jiraInstanceId(jira);
  const access = followJiraAccess(
    base,
    token(jira.tokenFile),
    http.clock.wallMs,
  );
  const transport = createRestTransport({
    ...http,
    fetch: access.watch(http.fetch),
    key: keys.all,
    base,
    probePath: JIRA_PROFILE_PATH,
    authorization() {
      const current = access.token();
      return current === undefined ? undefined : `Bearer ${current}`;
    },
    quotaReset: jiraQuotaReset,
    longestWaitMs: LONGEST_WAIT_MS,
  });
  const source = {
    governed,
    key: keys.all,
    scope,
    transport: transport.send,
    quotaResetAtMs: transport.quotaResetAtMs,
    requestId: randomUUID,
  };
  const reader = createJiraReader({
    ...source,
    ...(background < limit ? { backgroundBudgetKey: keys.background } : {}),
    ...(polling > 0 ? { pollingBudgetKey: keys.polling } : {}),
    ...(delivery > 0 ? { deliveryBudgetKey: keys.delivery } : {}),
    sourceInstanceId,
    projects: jira.projects,
    listedValues,
    siteRead: access.siteRead,
  });
  const issues: TrackerIssueSource = {
    organizationId: sourceInstanceId,
    teams: jira.projects.flatMap(({ projectId, key }) =>
      teamTargets(config, projectId).map((repository) => ({
        teamId: projectId,
        repository,
        key,
      })),
    ),
    pickupLabel: jira.pickupLabel,
    startOf: createJiraStartCheck(source, sourceInstanceId, access.siteRead),
    issueNumbered: reader.issueNumbered,
    projectKey: reader.projectKey,
    isReadable: access.isReadable,
    readsBeforeOffer: true,
    readOnly: true,
  };
  const lister = (
    options: Pick<
      Parameters<typeof createLinearIssueLister>[0],
      "storage" | "nowMs" | "onDefect" | "refresher"
    >,
  ) =>
    listedPerToken(
      createLinearIssueLister({
        ...options,
        organizationId: sourceInstanceId,
        reader,
        pickupLabel: jira.pickupLabel,
        isMapped: () => true,
        accessRestoredAtMs: access.readableSinceMs,
        stopOnAccessMissing: true,
      }),
      token(jira.tokenFile, true),
    );
  return {
    readers: [reader],
    issues,
    lister,
    checks: [[keys.all, transport.probe]] as const,
  };
}
