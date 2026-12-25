// Scope: build the reader of the configured Jira site: how its token is sent,
// how Jira names the end of a spent quota, and whether Jira still answers it.
import { randomUUID } from "node:crypto";
import type {
  CredentialVerdict,
  HttpOptions,
  QuotaReset,
} from "../adapters/sources/http.ts";
import { createRestTransport } from "../adapters/sources/rest-transport.ts";
import type {
  GovernedDependencies,
  SendResult,
} from "../core/governed-call.ts";
import {
  createJiraReader,
  createJiraStartCheck,
  JIRA_PROFILE_PATH,
  JIRA_SITE_READS,
} from "../intake/jira-reader.ts";
import { createLinearIssueLister } from "../intake/linear-listing.ts";
import type { SourceScope } from "../intake/index.ts";
import type { TrackerIssueSource } from "./issue-offers.ts";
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

/**
 * Follow whether Jira takes the token in use now. A read of one issue or
 * project is refused with 403 or 404 when only that is gone, so it settles
 * nothing. A token that Jira has not answered yet counts as unread: it can have
 * ended while the Hub was down, and a new one can be a wrong one. Jira can also
 * refuse the reads of the whole site and still answer for one issue, so each of
 * those has to be answered since the start and since its last refusal.
 *
 * Answers can come in another order than their requests went out. So only a
 * request that began after a refusal takes it back, and only while the token it
 * began with is still in use.
 */
function followAccess(authorization: () => string | undefined) {
  let taken: string | undefined;
  /** The last refusal of the token, and of each site read not answered since. */
  let refusal = {};
  const unanswered = new Map([...JIRA_SITE_READS].map((path) => [path, {}]));
  return {
    isReadable: () =>
      unanswered.size === 0 && taken !== undefined && taken === authorization(),
    onCredential(verdict: CredentialVerdict) {
      if (verdict === "accepted") return;
      taken = undefined;
      refusal = {};
    },
    follow(path: string) {
      const sent = authorization();
      const before = refusal;
      return (answer: SendResult<unknown>) => {
        if (answer.kind === "success") {
          if (refusal === before && sent === authorization()) taken = sent;
        } else if (
          answer.kind === "refused" &&
          answer.code === "access-missing" &&
          JIRA_SITE_READS.has(path)
        )
          unanswered.set(path, {});
      };
    },
    siteRead(path: string) {
      const sent = authorization();
      const before = unanswered.get(path);
      return () => {
        if (unanswered.get(path) === before && sent === authorization())
          unanswered.delete(path);
      };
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
  const authorization = () => {
    const current = currentToken();
    return current === undefined ? undefined : `Bearer ${current}`;
  };
  const access = followAccess(authorization);
  const transport = createRestTransport({
    ...http,
    onCredential(verdict, sent) {
      access.onCredential(verdict);
      http.onCredential?.(verdict, sent);
    },
    key: KEYS.jira,
    base: jiraBase(jira),
    probePath: JIRA_PROFILE_PATH,
    authorization,
    quotaReset: jiraQuotaReset,
    longestWaitMs: LONGEST_WAIT_MS,
    follow: access.follow,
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
