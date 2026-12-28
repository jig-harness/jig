// Scope: what `doctor` says about reading Jira on an installed hub: whether the
// settings of the sign-in and of the Hub agree, whether the files keep their
// secrets, whether the renewal runs, and how the sign-in stands, with what to
// do about each. It says nothing where Jira is not set up, and never a secret.
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { JIRA_CALLBACK_PATH } from "../../packages/hub/src/server/jira-callback-path.ts";
import type { Finding } from "../../packages/hub/src/program/finding.ts";
import { assertFixed } from "../../packages/hub/src/program/jira-folder.ts";
import {
  folderOf,
  type JiraSignInConfig,
  NEW_CLIENT_SECRET,
  readClientSecret,
  recordedStatus,
  signInFile,
  tokenFile,
} from "../../packages/hub/src/program/jira-sign-in.ts";
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { readJson } from "./config.ts";
import { RENEWAL_TIMER, signInHere } from "./jira-installed.ts";
import type { HubSourceRunner } from "./source.ts";

const ON = "tools/hub-install/jira.ts on";

const finding = (level: Finding["level"], text: string): Finding => ({
  level,
  check: "jira",
  text,
});
const fail = (text: string) => finding("fail", text);

/** What a check says when it cannot be made at all. */
function said(check: () => Finding | undefined): Finding | undefined {
  try {
    return check();
  } catch (error) {
    return fail(error instanceof Error ? `${error.message}.` : "Not readable.");
  }
}

/** Which settings of the sign-in and of the Hub do not belong together. */
function settingsFinding(
  signIn: JiraSignInConfig,
  document: Readonly<Record<string, unknown>>,
  hub: HubSourceRunner,
): Finding {
  const { jira } = isRecord(document.sources) ? document.sources : {};
  if (!isRecord(jira))
    return fail(`The Hub does not read Jira yet. Run ${ON} with --jira-file.`);
  const keys = Object.values(Object(jira.projects)).map(
    (project) => Object(project).key,
  );
  const wrong = Object.entries({
    cloudId: jira.cloudId === signIn.cloudId,
    tokenFile: jira.tokenFile === tokenFile(signIn),
    projects: isDeepStrictEqual(
      keys.toSorted(byCodeUnit),
      [...signIn.projects].toSorted(byCodeUnit),
    ),
    reader: signIn.reader === hub.hub.uid,
    callback:
      signIn.callback === `${document.dashboardOrigin}${JIRA_CALLBACK_PATH}`,
  }).flatMap(([name, isRight]) => (isRight ? [] : [name]));
  return wrong.length
    ? fail(
        `The settings of the sign-in and of the Hub do not agree: ${wrong.join(", ")}. Run tools/hub-install/jira.ts off, then on.`,
      )
    : finding("ok", "The settings of the sign-in and of the Hub agree.");
}

/** Whether a file is there that is not `owner`'s alone. One that is missing
 * shows in how the sign-in stands. */
function isExposed(file: string, owner: number): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return (
    stat !== undefined &&
    (!stat.isFile() || stat.uid !== owner || (stat.mode & 0o177) !== 0)
  );
}

function filesFinding(signIn: JiraSignInConfig): Finding {
  assertFixed(folderOf(signIn));
  readClientSecret(signIn);
  const root = process.getuid?.() ?? 0;
  const exposed = [
    ...(isExposed(signInFile(signIn), root) ? [signInFile(signIn)] : []),
    ...(isExposed(tokenFile(signIn), signIn.reader) ? [tokenFile(signIn)] : []),
  ];
  if (exposed.length)
    return fail(
      `Not a file that its own account alone can read: ${exposed.join(", ")}. Somebody may have read it: remove the app under Connected apps in the Atlassian account, then run tools/hub-install/jira.ts off, then on.`,
    );
  return existsSync(join(folderOf(signIn), NEW_CLIENT_SECRET))
    ? fail(
        "A change of the account or of the app's secret was cut short. Run the same command of tools/hub-install/jira.ts again.",
      )
    : finding(
        "ok",
        "The folder, the app's secret and the sign-in are root's alone, and the token is the Hub's.",
      );
}

function timerFinding({ runner }: HubSourceRunner): Finding {
  const active = runner(["systemctl", "is-active", RENEWAL_TIMER]);
  return active.exitCode === 0
    ? finding("ok", "The renewal runs every minute.")
    : fail(
        `The renewal does not run, so the token ends within the hour. Run ${ON}.`,
      );
}

/** How the sign-in stood when the renewal last looked, and what to do. */
function standingFinding(signIn: JiraSignInConfig): Finding {
  const status = recordedStatus(signIn);
  if (!status) return fail(`No account has signed in yet. Run ${ON}.`);
  const { state, site, accountName, accountId, since, reason } = status;
  const who = `${accountName} (${accountId}) at ${site}`;
  if (state === "signed-in")
    return finding(
      "ok",
      `Signed in as ${who}, renewed last at ${status.renewedAt}.`,
    );
  const now = `The sign-in of ${who}`;
  const why = `${since ? ` since ${since}` : ""}: ${reason ?? "no reason is written down"}.`;
  if (state === "waiting")
    return finding(
      "warn",
      `${now} waits for a renewal${why} This passes by itself.`,
    );
  if (state === "ended")
    return fail(
      `${now} has ended${why} Run ${ON} and sign in as that account again.`,
    );
  return fail(
    `${now} is refused${why} Correct what this names, and the next renewal takes it; or run ${ON}.`,
  );
}

/** Every finding about Jira, none where it was never set up. */
export function jiraFindings(
  hub: HubSourceRunner,
  signInConfig: string,
): readonly Finding[] {
  const document = Object(readJson(hub.paths.hubConfig));
  let signIn: JiraSignInConfig | undefined;
  const settings = said(() => {
    signIn = signInHere(signInConfig);
    if (signIn) return settingsFinding(signIn, document, hub);
    return isRecord(document.sources) && document.sources.jira !== undefined
      ? fail(`The Hub reads Jira, and ${signInConfig} is missing.`)
      : undefined;
  });
  const here = signIn;
  const others = here
    ? [
        said(() => filesFinding(here)),
        said(() => timerFinding(hub)),
        said(() => standingFinding(here)),
      ]
    : [];
  return [settings, ...others].filter((one) => one !== undefined);
}
