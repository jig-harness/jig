// Scope: what `renew-tokens` tells and asks the Hub on its own machine, over the
// administration socket: each request to Atlassian is taken from the Hub's
// outbound budget, and how the sign-in stands is shown to a person there. A Hub
// that does not answer holds no renewal back: the pace in the sign-in file
// bounds that one too.
import { askHub } from "./administration-cli.ts";
import { readConfig } from "./config.ts";
import { PassingProblem } from "./credential-files.ts";
import type { Admit } from "./jira-atlassian.ts";
import type { JiraSignInConfig, Standing } from "./jira-sign-in.ts";
import { JIRA_BUDGET_SPENT } from "./jira-standing.ts";

/** The sign-in is locked meanwhile, and the Hub is on this machine. */
const ANSWER_MS = 3_000;

export interface HubOfSignIn {
  readonly admit: Admit;
  tell(standing: Standing): Promise<void>;
}

export function hubOf({ hub, app, cloudId }: JiraSignInConfig): HubOfSignIn {
  let isSilent = hub === undefined;

  /** The code of a refusal, or undefined. After one failure it is not asked
   * again in this run. */
  async function ask(command: string, more: object = {}) {
    if (hub === undefined || isSilent) return undefined;
    try {
      const answer = await askHub(
        readConfig(hub, "provision"),
        { command, app, cloudId, ...more },
        ANSWER_MS,
      );
      return answer.ok ? undefined : answer.code;
    } catch (error) {
      void error;
      isSilent = true;
      console.error(
        JSON.stringify({ event: "jira-hub-not-asked", app, cloudId }),
      );
      return undefined;
    }
  }

  return {
    async admit() {
      if ((await ask("jira-sign-in-request")) === JIRA_BUDGET_SPENT)
        throw new PassingProblem(
          "The Hub's budget for this hour is spent. The renewal goes on in the next one",
        );
    },
    async tell({ state, since, reason }) {
      await ask("jira-sign-in-standing", {
        state,
        ...(since === undefined ? {} : { since }),
        ...(reason === undefined ? {} : { reason }),
      });
    },
  };
}
