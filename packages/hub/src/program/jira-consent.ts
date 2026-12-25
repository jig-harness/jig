// Scope: `consent-jira <configuration> [--account <account ID>]`, which an
// operator runs on the machine that keeps the sign-in. It prints Atlassian's
// address, takes the address the browser was sent back to, checks what the new
// token reaches, and only then replaces the sign-in.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { reasonOf, RenewalProblem, takeTurn } from "./credential-files.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { exact } from "./fields.ts";
import {
  type Account,
  checkAccess,
  ConsentEnded,
  requestTokens,
} from "./jira-atlassian.ts";
import { JIRA_TURN_MS } from "./jira-renewal.ts";
import {
  jiraConfig,
  type JiraSignInConfig,
  keep,
  OFFLINE,
  readClientSecret,
  readSignIn,
  recordSignInStatus,
  SCOPES,
  signInFile,
} from "./jira-sign-in.ts";

const AUTHORIZE = "https://auth.atlassian.com/authorize";
/** How long a `state` is good for. */
const STATE_MS = 10 * 60_000;
/** The sign-in is locked while the operator is asked. */
const CONFIRM_MS = 5 * 60_000;
const MOST_ADDRESS = 8_192;

const REFUSED_ADDRESS =
  "This address is not the answer to this command. Nothing was sent. Run the command again and paste the whole address";

function authorizeAddress(config: JiraSignInConfig, state: string): string {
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

/** The lines that the operator types, each within its time. */
function typedLines() {
  const input = createInterface({ input: process.stdin, terminal: false });
  const lines = input[Symbol.asyncIterator]();
  return {
    async next(ms: number, late: string): Promise<string> {
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => timeout.reject(new RenewalProblem(late)),
        ms,
      );
      try {
        const { value, done } = await Promise.race([
          lines.next(),
          timeout.promise,
        ]);
        return done ? "" : value;
      } finally {
        clearTimeout(timer);
      }
    },
    [Symbol.dispose]() {
      input.close();
      process.stdin.destroy();
    },
  };
}

/** The account whose edits count as the Hub's own. It never changes here. */
function expectedAccount(
  config: JiraSignInConfig,
  named: string | undefined,
): string | undefined {
  const kept = readSignIn(config)?.accountId;
  if (kept !== undefined && named !== undefined && kept !== named)
    throw new RenewalProblem(
      `This sign-in belongs to another account, ${kept}`,
    );
  const account = kept ?? named;
  if (account === undefined && config.app === "write")
    throw new RenewalProblem(
      "Name the account that the Hub reads as with --account: its consent comes first",
    );
  return account;
}

/** Send the operator to Atlassian, and take the code they come back with. */
async function askForCode(
  config: JiraSignInConfig,
  lines: ReturnType<typeof typedLines>,
): Promise<string> {
  const state = randomBytes(32).toString("base64url");
  const beganMs = Temporal.Now.instant().epochMilliseconds;
  const late = "The address came later than ten minutes: run the command again";
  console.log(
    [
      "Open this address in a private window, and sign in as the account made for the Hub:",
      "",
      authorizeAddress(config, state),
      "",
      "Then paste the whole address that the browser was sent to. Its page need not load.",
    ].join("\n"),
  );
  const pasted = await lines.next(STATE_MS, late);
  const code = codeOf(pasted, config.callback, state);
  if (Temporal.Now.instant().epochMilliseconds - beganMs >= STATE_MS)
    throw new RenewalProblem(late);
  return code;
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
      "Is this the account made for the Hub? Type yes to keep this sign-in.",
    ].join("\n"),
  );
  const answer = await lines.next(CONFIRM_MS, "The account was not confirmed");
  if (answer.trim() !== "yes")
    throw new RenewalProblem("The account was not confirmed");
}

async function consent(
  config: JiraSignInConfig,
  named: string | undefined,
): Promise<void> {
  const secret = readClientSecret(config);
  expectedAccount(config, named);
  using lines = typedLines();
  const code = await askForCode(config, lines);
  using _turn = takeTurn(signInFile(config), JIRA_TURN_MS);
  const tokens = await requestTokens(config, secret, {
    grant_type: "authorization_code",
    code,
    redirect_uri: config.callback,
  });
  const who = await checkAccess(config, tokens);
  // Read again under the lock: another consent may have come first.
  await confirm(who, expectedAccount(config, named), lines);
  const consentedAt = Temporal.Now.instant().toString();
  recordSignInStatus(config, keep(config, { ...who, consentedAt }, tokens));
  console.log("Signed in. The renewal timer keeps it from now on.");
}

function readArguments(args: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { account: { type: "string" } },
    allowPositionals: true,
  });
  const [file, ...more] = positionals;
  if (file === undefined || more.length > 0)
    throw new Refusal(
      "invalid-configuration",
      undefined,
      "expected consent-jira <configuration> [--account <account ID>]",
    );
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  exact(value, ["jira"]);
  return { config: jiraConfig(value.jira), account: values.account };
}

export async function consentJira(args: readonly string[]): Promise<void> {
  let given: ReturnType<typeof readArguments>;
  try {
    given = checked("invalid-configuration", () => readArguments(args));
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
    return;
  }
  try {
    await consent(given.config, given.account);
  } catch (error) {
    const reason =
      error instanceof ConsentEnded
        ? "Atlassian does not take this code: run the command again"
        : reasonOf(error);
    console.error(`${reason}.`);
    process.exitCode = 1;
  }
}
