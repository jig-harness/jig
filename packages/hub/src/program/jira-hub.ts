// Scope: what `renew-tokens` tells and asks the Hub on its own machine, over the
// administration socket: each request to Atlassian is taken from the Hub's
// outbound budget, and the Hub hears whether any Jira sign-in of this machine
// needs a person. A Hub that does not answer holds no renewal back: the pace in
// the sign-in file bounds that one too.
import { readdirSync } from "node:fs";
import { askHub } from "./administration-cli.ts";
import { readConfig } from "./config.ts";
import { PassingProblem } from "./credential-files.ts";
import type { Admit } from "./jira-atlassian.ts";
import { assertFixed, SIGN_INS } from "./jira-folder.ts";
import {
  folderOf,
  isCloudId,
  type JiraSignInConfig,
  needsPerson,
  recordedState,
  type Standing,
} from "./jira-sign-in.ts";
import { JIRA_BUDGET_SPENT } from "./jira-standing.ts";

/** The sign-in is locked meanwhile, and the Hub is on this machine. */
const ANSWER_MS = 3_000;

export interface HubOfSignIn {
  readonly admit: Admit;
  tell(standing: Standing): Promise<void>;
}

/** Whether any sign-in of this machine needs a person, so that a Hub that has
 * just started hears of all of them from the first run of any. */
function anyNeedsPerson(): boolean {
  return readdirSync(SIGN_INS).some((name) => {
    const [, cloudId = "", app] = /^(.+)-(read|write)$/.exec(name) ?? [];
    if (!isCloudId(cloudId) || (app !== "read" && app !== "write"))
      return false;
    let isNeeded = true;
    try {
      assertFixed(folderOf({ cloudId, app }));
      isNeeded = needsPerson(recordedState({ cloudId, app }));
    } catch (error) {
      // Its own run is refused for the same reason.
      void error;
    }
    return isNeeded;
  });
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
        { command, ...more },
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
    async tell({ state }) {
      await ask("jira-sign-in-standing", {
        needsPerson: needsPerson(state) || anyNeedsPerson(),
      });
    },
  };
}
