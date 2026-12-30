// Scope: `consent-jira <configuration> [--account <account ID>] [--hub <the
// Hub's configuration> --person <your name at the front>]`, which an operator
// runs on the machine that keeps the sign-in. With `--new-secret` it signs in
// with the app's secret in `new-client-secret`, which takes the other one's
// place once Atlassian has taken it. It prints Atlassian's address,
// takes the address the browser was sent back to, from the Hub or pasted,
// checks what the new token reaches, and only then replaces the sign-in.
// `change-jira-account <new configuration> --from <account ID>` does the same
// for another account than the one that the sign-in has.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  reasonOf,
  RenewalProblem,
  syncDirectory,
  takeTurn,
} from "./credential-files.ts";
import { readAdministration } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { exact } from "./fields.ts";
import {
  type Account,
  checkAccess,
  ConsentEnded,
  requestTokens,
} from "./jira-atlassian.ts";
import { STATE_MS } from "./jira-callback.ts";
import { waitAtHub } from "./jira-callback-wait.ts";
import { assertFixed } from "./jira-folder.ts";
import { JIRA_TURN_MS } from "./jira-renewal.ts";
import {
  CLIENT_SECRET,
  folderOf,
  jiraConfig,
  type JiraSignInConfig,
  keep,
  NEW_CLIENT_SECRET,
  OFFLINE,
  readClientSecret,
  readSignIn,
  recordStanding,
  SCOPES,
  signInFile,
} from "./jira-sign-in.ts";

const AUTHORIZE = "https://auth.atlassian.com/authorize";
/** The sign-in is locked while the operator is asked. */
const CONFIRM_MS = 5 * 60_000;
const MOST_ADDRESS = 8_192;

const REFUSED_ADDRESS =
  "This address is not the answer to this command. Nothing was sent. Run the command again and paste the whole address";

/** The Hub that waits for the browser, and the person whose browser it is. */
interface AtHub {
  readonly hub: string;
  readonly person: string;
}

/** What the browser's address carries, and what stays with this command: only
 * whoever has the verifier can exchange the code (PKCE, RFC 7636). */
interface Asked {
  readonly state: string;
  readonly verifier: string;
}

function authorizeAddress(
  config: JiraSignInConfig,
  { state, verifier }: Asked,
): string {
  const url = new URL(AUTHORIZE);
  // `selectedIds` offers the configured site only on the consent screen.
  const query = {
    audience: "api.atlassian.com",
    client_id: config.clientId,
    scope: [...SCOPES[config.app], OFFLINE].join(" "),
    redirect_uri: config.callback,
    state,
    response_type: "code",
    prompt: "consent",
    selectedIds: config.cloudId,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  };
  for (const [name, value] of Object.entries(query))
    url.searchParams.set(name, value);
  // Atlassian writes a space between two scopes as %20.
  return url.href.replaceAll("+", "%20");
}

function isSame(given: string, expected: string): boolean {
  const [one, other] = [Buffer.from(given), Buffer.from(expected)];
  return one.length === other.length && timingSafeEqual(one, other);
}

/** The code of the callback's address, when it answers this very command. */
function codeOf(text: string, callback: string, state: string): string {
  const url = text.length <= MOST_ADDRESS ? URL.parse(text.trim()) : null;
  const one = (name: string) => {
    const values = url?.searchParams.getAll(name) ?? [];
    return values.length > 1 ? undefined : (values[0] ?? "");
  };
  const [given, code, error] = [one("state"), one("code"), one("error")];
  if (
    !url ||
    `${url.origin}${url.pathname}` !== callback ||
    given === undefined ||
    code === undefined ||
    error === undefined ||
    !isSame(given, state) ||
    Boolean(code) === Boolean(error)
  )
    throw new RenewalProblem(REFUSED_ADDRESS);
  if (error)
    throw new RenewalProblem(
      `Atlassian refused the consent (${/^[a-z_]{1,64}$/.test(error) ? error : "no reason"})`,
    );
  return code;
}

/** The lines of standard input. An installed program may not import
 * `node:readline`. */
async function* linesTyped(): AsyncGenerator<string> {
  let begun = "";
  for await (const text of process.stdin.setEncoding("utf8")) {
    const lines = `${begun}${text}`.split("\n");
    begun = lines.pop() ?? "";
    yield* lines;
  }
  if (begun) yield begun;
}

/** The lines that the operator types, each within its time. */
function typedLines() {
  const lines = linesTyped();
  let asked: ReturnType<typeof lines.next> | undefined;
  return {
    /** The next line, or what comes some `other` way before it. The line that
     * was then not typed is the next one's. */
    async next(
      ms: number,
      late: string,
      other: Promise<string> = Promise.race([]),
    ): Promise<string> {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => timeout.reject(new RenewalProblem(late)),
        ms,
      );
      try {
        asked ??= lines.next();
        const got = await Promise.race([asked, timeout.promise, other]);
        if (typeof got === "string") return got;
        asked = undefined;
        return got.done ? "" : got.value;
      } finally {
        clearTimeout(timer);
      }
    },
    [Symbol.dispose]() {
      process.stdin.destroy();
    },
  };
}

/** The account whose edits count as the Hub's own. It never changes here. */
function expectedAccount(
  config: JiraSignInConfig,
  named: string | undefined,
  from: string | undefined,
): string | undefined {
  const isChange = from !== undefined;
  const kept = readSignIn(config, { anyClient: isChange })?.accountId;
  const owner = from ?? named;
  if (owner !== undefined && kept !== owner && (isChange || kept !== undefined))
    throw new RenewalProblem(
      `This sign-in belongs to another account, ${kept ?? "none yet"}`,
    );
  const account = isChange ? named : (kept ?? named);
  if (account === undefined && config.app === "write")
    throw new RenewalProblem(
      "Name the account that the Hub reads as with --account: its consent comes first",
    );
  return account;
}

/** The secret that Atlassian has just taken goes over the one before. */
function promoteSecret(config: JiraSignInConfig): void {
  const folder = folderOf(config);
  renameSync(join(folder, NEW_CLIENT_SECRET), join(folder, CLIENT_SECRET));
  syncDirectory(folder);
}

/** The new app's secret takes its place after the new sign-in is on disk. A stop
 * in between leaves both, and the same command then only does this. */
function finishChange(config: JiraSignInConfig, from: string): boolean {
  const held = readSignIn(config, { anyClient: true });
  if (
    held?.clientId !== config.clientId ||
    held.earlierAccounts?.at(-1) !== from ||
    !existsSync(join(folderOf(config), NEW_CLIENT_SECRET))
  )
    return false;
  promoteSecret(config);
  return true;
}

/** Send the operator to Atlassian, and take the code they come back with. */
async function askForCode(
  config: JiraSignInConfig,
  atHub: AtHub | undefined,
  lines: ReturnType<typeof typedLines>,
): Promise<{ readonly code: string; readonly code_verifier: string }> {
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const beganMs = Temporal.Now.instant().epochMilliseconds;
  const late = "The address came later than ten minutes: run the command again";
  await using callback =
    atHub && (await waitAtHub({ ...atHub, state, callback: config.callback }));
  console.log(
    [
      "Open this address in a private window, and sign in as the account made for the Hub:",
      "",
      authorizeAddress(config, { state, verifier }),
      "",
      callback
        ? "This command goes on by itself once the browser is back. If its page does not say so, paste its whole address here."
        : "Then paste the whole address that the browser was sent to. Its page need not load.",
    ].join("\n"),
  );
  const address = await lines.next(STATE_MS, late, callback?.address());
  const code = codeOf(address, config.callback, state);
  if (Temporal.Now.instant().epochMilliseconds - beganMs >= STATE_MS)
    throw new RenewalProblem(late);
  return { code, code_verifier: verifier };
}

/** Only the Hub's own account, and only when the operator says that it is. */
async function confirm(
  who: Account,
  expected: string | undefined,
  lines: ReturnType<typeof typedLines>,
): Promise<void> {
  const shown = `${who.accountName} (${who.accountId})`;
  if (expected !== undefined && who.accountId !== expected)
    throw new RenewalProblem(
      `${shown} is another account than the Hub's, ${expected}. Sign in as that one`,
    );
  console.log(
    [
      `Site: ${who.site}`,
      `Account: ${shown}`,
      "Is this the account made for the Hub, which no automation rule in Jira acts as? Type yes to keep this sign-in.",
    ].join("\n"),
  );
  const answer = await lines.next(CONFIRM_MS, "The account was not confirmed");
  if (answer.trim() !== "yes")
    throw new RenewalProblem("The account was not confirmed");
}

/** Keep the sign-in of the account that agrees. With `from`, that account's
 * sign-in stays as it is until another one's is on disk. */
async function consent(
  config: JiraSignInConfig,
  named: string | undefined,
  atHub: AtHub | undefined,
  from: string | undefined,
  hasNewSecret: boolean,
): Promise<void> {
  assertFixed(folderOf(config));
  const isChange = from !== undefined;
  if (isChange) {
    using _turn = takeTurn(signInFile(config), JIRA_TURN_MS);
    if (finishChange(config, from)) return;
  }
  const secret = readClientSecret(
    config,
    isChange || hasNewSecret ? NEW_CLIENT_SECRET : CLIENT_SECRET,
  );
  expectedAccount(config, named, from);
  using lines = typedLines();
  const answer = await askForCode(config, atHub, lines);
  using _turn = takeTurn(signInFile(config), JIRA_TURN_MS);
  const tokens = await requestTokens(config, secret, {
    grant_type: "authorization_code",
    ...answer,
    redirect_uri: config.callback,
  });
  const who = await checkAccess(config, tokens);
  if (who.accountId === from)
    throw new RenewalProblem(`This is still the account ${from}`);
  // Read again under the lock: another consent may have come first.
  await confirm(who, expectedAccount(config, named, from), lines);
  const consentedAt = Temporal.Now.instant().toString();
  const earlier =
    readSignIn(config, { anyClient: isChange })?.earlierAccounts ?? [];
  const earlierAccounts = isChange ? [...earlier, from] : earlier;
  // Atlassian has taken it for this app, so the sign-in of either consent renews
  // with it: a stop from here on leaves nothing to put right.
  if (hasNewSecret) promoteSecret(config);
  const held = keep(config, { ...who, earlierAccounts, consentedAt }, tokens);
  recordStanding(config, held, { state: "signed-in" });
  if (isChange) finishChange(config, from);
  console.log("Signed in. The renewal timer keeps it from now on.");
}

function readArguments(args: readonly string[], changes: boolean) {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      account: { type: "string" },
      from: { type: "string" },
      hub: { type: "string" },
      person: { type: "string" },
      "new-secret": { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const [file, ...more] = positionals;
  const { account, from, hub, person, "new-secret": hasNewSecret } = values;
  if (
    file === undefined ||
    more.length > 0 ||
    (from !== undefined) !== changes ||
    (hasNewSecret && changes) ||
    (hub === undefined) !== (person === undefined)
  )
    throw new Refusal(
      "invalid-configuration",
      undefined,
      `expected ${changes ? "change-jira-account <new configuration> --from <account ID>" : "consent-jira <configuration> [--new-secret]"} [--account <account ID>] [--hub <the Hub's configuration> --person <your name at the front>]`,
    );
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  exact(value, ["jira"]);
  // What the Hub's configuration lacks is said before anything begins.
  if (hub !== undefined) readAdministration(hub);
  return {
    account,
    from,
    hasNewSecret,
    atHub:
      hub !== undefined && person !== undefined ? { hub, person } : undefined,
    config: jiraConfig(value.jira),
  };
}

async function run(args: readonly string[], changes: boolean): Promise<void> {
  let given: ReturnType<typeof readArguments>;
  try {
    given = checked("invalid-configuration", () =>
      readArguments(args, changes),
    );
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
    return;
  }
  try {
    const { config, account, from, atHub, hasNewSecret } = given;
    await consent(config, account, atHub, from, hasNewSecret);
  } catch (error) {
    const reason =
      error instanceof ConsentEnded
        ? "Atlassian does not take this code: run the command again"
        : reasonOf(error);
    console.error(`${reason}.`);
    process.exitCode = 1;
  }
}

export const consentJira = (args: readonly string[]): Promise<void> =>
  run(args, false);

export const changeJiraAccount = (args: readonly string[]): Promise<void> =>
  run(args, true);
