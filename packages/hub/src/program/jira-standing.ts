// Scope: what the running Hub knows of the Jira sign-ins on its machine: whether
// one of them needs a person, and nothing else. The renewing program takes each
// request from the Hub's outbound budget here and says how the sign-ins stand,
// which Health shows and Web Push tells. Kept in memory: the program says it
// again at each run, once a minute, for all of them.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { CredentialVerdict } from "../adapters/sources/http.ts";
import type { OutboundBudget } from "../core/outbound-budget.ts";
import {
  type Input,
  InvalidCommand,
  RefusedCommand,
} from "./administration-input.ts";

export const JIRA_SIGN_IN_KEY = "jira-sign-in";
/** A renewal takes five requests, twice an hour for each app. An outage takes
 * about sixty for one. */
export const JIRA_SIGN_IN_PER_HOUR = 240;
/** The code of the only answer that holds a renewal back. */
export const JIRA_BUDGET_SPENT = "budget-exhausted";

type SourceRead = NonNullable<ViewerHealthSummary["sourceReads"]>[number];

/** The same for every sign-in: viewers of any repository read it. */
const CARD: SourceRead = {
  source: "jira",
  name: "sign-in",
  state: "refused",
  readAtMs: null,
  reason:
    "A Jira sign-in needs a person. Its status on the Hub's machine says why.",
};

export interface JiraStandingOptions {
  readonly budget: OutboundBudget;
  /** Whether the Hub reads a Jira site. Without one it has no key to count by,
   * and the pace of the renewals bounds them alone. */
  readonly hasSite: boolean;
  readonly requestId: () => string;
  /** Hears whether any of the sign-ins needs a person. */
  readonly onVerdict: (verdict: CredentialVerdict) => void;
}

export function jiraStanding({
  budget,
  hasSite,
  requestId,
  onVerdict,
}: JiraStandingOptions) {
  let isRefused = false;
  return {
    /** One request to Atlassian, charged before it is sent. */
    async request(): Promise<object> {
      if (!hasSite) return {};
      const reserved = await budget.reserve({
        key: JIRA_SIGN_IN_KEY,
        kind: "call",
        cost: 1,
        requestId: requestId(),
      });
      if (!reserved.ok)
        throw new RefusedCommand(
          reserved.failure.code,
          "the outbound budget grants no request to Atlassian now",
        );
      await budget.settle(reserved.value.id, { sent: true });
      return {};
    },
    tell({ needsPerson }: Input): object {
      if (typeof needsPerson !== "boolean")
        throw new InvalidCommand("invalid needsPerson");
      isRefused = needsPerson;
      onVerdict(isRefused ? "refused" : "accepted");
      return {};
    },
    health: (): SourceRead[] => (isRefused ? [CARD] : []),
  };
}

export type JiraStanding = ReturnType<typeof jiraStanding>;
