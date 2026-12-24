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
  JIRA_SITE_READS,
} from "../intake/jira-reader.ts";
import { createLinearIssueLister } from "../intake/linear-listing.ts";
import type {
  RestPage,
  SourceScope,
  SourceTransport,
} from "../intake/index.ts";
import type { TrackerIssueSource } from "./issue-offers.ts";
import { KEYS } from "./source-breakers.ts";
import {
  jiraBase,
  jiraInstanceId,
  type SourcesConfig,
  teamTargets,
} from "./sources-config.ts";
import { trackerShares } from "./tracker-shares.ts";

/** Jira's hourly quota is the longest one it names an end of. */
const LONGEST_WAIT_MS = 3_600_000;

/** Every reason for a refusal sends the end of its window as an ISO time. */
const jiraQuotaReset: QuotaReset = (headers) => {
  const reset = headers.get("x-ratelimit-reset");
  return reset === null ? null : Temporal.Instant.from(reset).epochMilliseconds;
};

/**
 * Follow whether Jira still takes the token. A read of one issue or project is
 * refused the same way when only that is gone, so it settles nothing. No
 * answer yet counts as unread: a token can have ended while the Hub was down.
 */
function followAccess(
  send: SourceTransport<RestPage>,
  hasToken: () => boolean,
) {
  let isTaken = false;
  return {
    isReadable: () => isTaken && hasToken(),
    send: async (call: Parameters<typeof send>[0]) => {
      const answer = await send(call);
      if (answer.kind === "success") isTaken = true;
      else if (
        answer.kind === "refused" &&
        answer.code === "access-missing" &&
        (answer.unsent || JIRA_SITE_READS.has(call.operation))
      )
        isTaken = false;
      return answer;
    },
  };
}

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
  const currentToken = token(jira.tokenFile);
  const sourceInstanceId = jiraInstanceId(jira);
  const transport = createRestTransport({
    ...http,
    key: KEYS.jira,
    base: jiraBase(jira),
    probePath: JIRA_PROFILE_PATH,
    authorization() {
      const current = currentToken();
      return current === undefined ? undefined : `Bearer ${current}`;
    },
    quotaReset: jiraQuotaReset,
    longestWaitMs: LONGEST_WAIT_MS,
  });
  const access = followAccess(
    transport.send,
    () => currentToken() !== undefined,
  );
  const source = {
    governed,
    key: KEYS.jira,
    scope,
    transport: access.send,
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
    startOf: createJiraStartCheck(source, sourceInstanceId),
    isReadable: access.isReadable,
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
    });
  return {
    readers: [reader],
    issues,
    lister,
    checks: [[KEYS.jira, transport.probe]] as const,
  };
}
