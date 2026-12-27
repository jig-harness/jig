// Scope: what `renew-tokens` tells and asks the Hub on its own machine, over the
// administration socket: each request to Atlassian is taken from the Hub's
// outbound budget, and the Hub hears whether any Jira sign-in of this machine
// needs a person. A Hub that does not answer holds no renewal back: the pace in
// the sign-in file bounds that one too.
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import { askHub } from "./administration-cli.ts";
import { readAdministration } from "./config.ts";
import { PassingProblem } from "./credential-files.ts";
import { checked, problemOf, Refusal } from "./failure.ts";
import type { Admit } from "./jira-atlassian.ts";
import { assertFixed, SIGN_INS } from "./jira-folder.ts";
import {
  folderOf,
  isCloudId,
  type JiraSignInConfig,
  needsPerson,
  recordedState,
  signInFile,
  type Standing,
  tokenFile,
} from "./jira-sign-in.ts";
import { JIRA_BUDGET_SPENT } from "./jira-standing.ts";

/** The sign-in is locked meanwhile, and the Hub is on this machine. */
const ANSWER_MS = 3_000;

export interface HubOfSignIn {
  readonly admit: Admit;
  tell(standing: Standing): Promise<void>;
}

type Named = Pick<JiraSignInConfig, "app" | "cloudId">;

/** A refusal takes the token before the status says so, and a stop may come in
 * between. */
const lacksToken = (config: Named) =>
  existsSync(signInFile(config)) && !existsSync(tokenFile(config));

/** Whether any sign-in of this machine needs a person, so that a Hub that has
 * just started hears of all of them from the first run of any. One whose status
 * cannot be read or written needs one too. */
function anyNeedsPerson(): boolean {
  return readdirSync(SIGN_INS).some((name) => {
    const [, cloudId = "", app] = /^(.+)-(read|write)$/.exec(name) ?? [];
    if (!isCloudId(cloudId) || (app !== "read" && app !== "write"))
      return false;
    const config = { cloudId, app } as const;
    let isNeeded = true;
    try {
      assertFixed(folderOf(config));
      accessSync(folderOf(config), constants.W_OK);
      isNeeded = needsPerson(recordedState(config)) || lacksToken(config);
    } catch (error) {
      // Its own run fails for the same reason, or could not write its status.
      void error;
    }
    return isNeeded;
  });
}

/** Why the Hub was not asked, in closed words: the program's own code, and the
 * innermost one, which tells a Hub that is slow from one that is not there. */
function whyNotAsked(error: unknown) {
  const { cause } = Object(error) as { cause?: unknown };
  const isLate = cause instanceof Error && cause.name === "TimeoutError";
  return {
    code: error instanceof Refusal ? error.code : "internal-defect",
    problem: isLate ? "timeout" : problemOf(error),
  };
}

export function hubOf({ hub, app, cloudId }: JiraSignInConfig): HubOfSignIn {
  let isSilent = hub === undefined;

  /** The code of a refusal, or undefined. After one failure it is not asked
   * again in this run. */
  async function ask(command: string, more: object = {}) {
    if (hub === undefined || isSilent) return undefined;
    try {
      const answer = await askHub(
        checked("invalid-configuration", () => readAdministration(hub)),
        { command, ...more },
        ANSWER_MS,
      );
      return answer.ok ? undefined : answer.code;
    } catch (error) {
      isSilent = true;
      const event = "jira-hub-not-asked";
      console.error(
        JSON.stringify({ event, app, cloudId, ...whyNotAsked(error) }),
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
