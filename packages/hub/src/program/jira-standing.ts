// Scope: what the running Hub knows of the Jira sign-ins on its machine. It has
// none of their secrets. The renewing program takes each request from the Hub's
// outbound budget here and says how its sign-in stands, which Health shows and
// Web Push tells when it needs a person. Kept in memory: the program says it
// again at each run, once a minute.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import type { CredentialVerdict } from "../adapters/sources/http.ts";
import type { OutboundBudget } from "../core/outbound-budget.ts";
import {
  type Input,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";
import { type JiraApp, isCloudId } from "./jira-sign-in.ts";

export const JIRA_SIGN_IN_KEY = "jira-sign-in";
/** A renewal takes five requests, twice an hour for each app. An outage takes
 * about sixty for one. */
export const JIRA_SIGN_IN_PER_HOUR = 240;
/** The code of the only answer that holds a renewal back. */
export const JIRA_BUDGET_SPENT = "budget-exhausted";

const STATES = ["signed-in", "waiting", "refused", "ended"] as const;
const MOST_SIGN_INS = 16;
const MOST_REASON = 256;

type SourceRead = NonNullable<ViewerHealthSummary["sourceReads"]>[number];

interface Told {
  readonly app: JiraApp;
  readonly state: (typeof STATES)[number];
  readonly since: string | undefined;
  readonly reason: string | undefined;
}

const SAFE = /[^\x20-\x7e]/g;
const NEXT_STEP =
  "Run consent-jira again as the same account on the machine that keeps the sign-in.";

function reasonFor({ app, state, since, reason = "no reason given" }: Told) {
  const from = since === undefined ? "" : ` since ${since.slice(0, 16)}Z`;
  return state === "ended"
    ? `Atlassian ended the Jira sign-in of the ${app} app${from}. ${NEXT_STEP}`
    : `The Jira sign-in of the ${app} app needs you${from}: ${reason}.`;
}

export interface JiraStandingOptions {
  readonly budget: OutboundBudget;
  readonly requestId: () => string;
  /** Hears whether any of the sign-ins needs a person. */
  readonly onVerdict: (verdict: CredentialVerdict) => void;
}

export function jiraStanding({
  budget,
  requestId,
  onVerdict,
}: JiraStandingOptions) {
  const told = new Map<string, Told>();

  function named(input: Input) {
    const { app } = input;
    if (app !== "read" && app !== "write")
      throw new InvalidCommand("invalid app");
    const cloudId = text(input, "cloudId");
    if (!isCloudId(cloudId)) throw new InvalidCommand("invalid cloudId");
    return { app, key: `${app} ${cloudId}` } as const;
  }

  const needsPerson = () =>
    [...told.values()].filter(
      ({ state }) => state === "refused" || state === "ended",
    );

  return {
    /** One request to Atlassian, charged before it is sent. */
    async request(input: Input): Promise<object> {
      named(input);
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
    tell(input: Input): object {
      const { app, key } = named(input);
      const state = STATES.find((name) => name === input.state);
      if (state === undefined) throw new InvalidCommand("invalid state");
      if (!told.has(key) && told.size >= MOST_SIGN_INS)
        throw new RefusedCommand("hub-busy", "too many Jira sign-ins");
      const optional = (field: string) =>
        input[field] === undefined
          ? undefined
          : text(input, field).replace(SAFE, "?").slice(0, MOST_REASON);
      told.set(key, {
        app,
        state,
        since: optional("since"),
        reason: optional("reason"),
      });
      onVerdict(needsPerson().length > 0 ? "refused" : "accepted");
      return {};
    },
    /** One entry for each sign-in that needs a person. */
    health: (): SourceRead[] =>
      needsPerson().map((one) => ({
        source: "jira",
        name: `${one.app} app`,
        state: "refused",
        readAtMs: null,
        reason: reasonFor(one),
      })),
  };
}

export type JiraStanding = ReturnType<typeof jiraStanding>;
