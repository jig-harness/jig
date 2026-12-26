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
import type { SourceScope } from "../intake/index.ts";
import type { TrackerIssueSource } from "./issue-offers.ts";
import { followJiraAccess } from "./jira-access.ts";
import { KEYS } from "./source-breakers.ts";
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

export function buildJiraSource({
  http,
  governed,
  scope,
  config,
  token,
}: {
  readonly http: HttpOptions;
  readonly governed: GovernedDependencies;
  readonly scope: SourceScope;
  readonly config: SourcesConfig;
  readonly token: (tokenFile: string) => () => string | undefined;
}) {
  const { jira } = config;
  if (!jira) return NO_SITE;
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
    key: KEYS.jira,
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
    key: KEYS.jira,
    scope,
    transport: transport.send,
    quotaResetAtMs: transport.quotaResetAtMs,
    requestId: randomUUID,
  };
  const reader = createJiraReader({
    ...source,
    ...(background < limit ? { backgroundBudgetKey: KEYS.jiraBackground } : {}),
    ...(polling > 0 ? { pollingBudgetKey: KEYS.jiraPolling } : {}),
    ...(delivery > 0 ? { deliveryBudgetKey: KEYS.jiraDelivery } : {}),
    sourceInstanceId,
    projects: jira.projects,
    siteRead: access.siteRead,
  });
  const issues: TrackerIssueSource = {
    organizationId: sourceInstanceId,
    teams: jira.projects.flatMap(({ projectId }) =>
      teamTargets(config, projectId).map((repository) => ({
        teamId: projectId,
        repository,
      })),
    ),
    pickupLabel: jira.pickupLabel,
    startOf: createJiraStartCheck(source, sourceInstanceId, access.siteRead),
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
    createLinearIssueLister({
      ...options,
      organizationId: sourceInstanceId,
      reader,
      pickupLabel: jira.pickupLabel,
      isMapped: () => true,
      accessRestoredAtMs: access.readableSinceMs,
      stopOnAccessMissing: true,
    });
  return {
    readers: [reader],
    issues,
    lister,
    checks: [[KEYS.jira, transport.probe]] as const,
  };
}
