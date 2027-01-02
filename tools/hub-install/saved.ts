// Scope: what an earlier run saved, and whether it still works. The root step
// reads the private files and asks GitHub with each token. It answers `ok`,
// `missing` or `refused` and never a value. Only a 401 makes a token refused:
// any other answer, or none, stops the run and leaves everything as it is.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { parseToken } from "../../packages/protocol/src/token-file.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import {
  defaultHarness,
  harnesses,
} from "../../plugin/shared/agent-harness/index.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { nameProblem } from "./access-answer.ts";
import { hasStanding } from "./access.ts";
import type { Account, Accounts } from "./accounts.ts";
import { ownedRegularFile, type Runner } from "./commands.ts";
import { readJson } from "./config.ts";
import {
  type AgentsJob,
  checkTokenRole,
  distinctGithubTokens,
  type GithubCheckOptions,
  GithubRefusal,
  type GithubRepositoryIdentity,
  type JobSecret,
  parseRepositorySlug,
  readGithubTokenFile,
  TOKEN_ROLES,
  TOKEN_WHAT,
  type TokenRole,
} from "./credentials.ts";
import { hasEnrollment } from "./join.ts";
import type { HubInstallLayout, HubInstallPaths } from "./layout.ts";
import { readTailscale } from "./machine.ts";
import type { HubSourceRunner } from "./source.ts";
import { HubInstallError } from "./staging.ts";

const SCHEMA = "jig-hub-install-saved/v1";
const UNCHANGED = "No saved token was changed.";
const SIGN_IN = "CLAUDE_CODE_OAUTH_TOKEN";

type State = "ok" | "missing" | "refused";

interface SavedToken {
  readonly state: State;
  /** The last day of a token that ends, as year-month-day. */
  readonly endsOn?: string;
}

/** What the root step tells the installer. No field holds a secret. */
export interface SavedReport {
  readonly schema: typeof SCHEMA;
  /** The repository as GitHub or hub.json names it, once one of them has. */
  readonly repository?: GithubRepositoryIdentity;
  readonly tokens: Readonly<Record<TokenRole, SavedToken>>;
  /** The agent tool that an earlier run prepared. */
  readonly agent?: string;
  /** Whether host.json names that tool, so that it can't be another one. */
  readonly isAgentFixed: boolean;
  /** The sign-in of that tool. Nothing here has tried it. */
  readonly agentSignIn: "ok" | "missing";
  /** Whether the Hub has a record of this machine's Tailscale login. */
  readonly isDashboardSettled: boolean;
  /** Whether this machine has a key for the Hub, also one that has ended. */
  readonly isJoinSettled: boolean;
}

/** The text of a private file of `owner`, or undefined when there is none. The
 * opened file is the one checked, and a link in its place is never followed. */
export function readPrivate(
  path: string,
  owner: Account,
  what: string,
): string | undefined {
  const problem = `The saved ${what}, ${path}, must be a private file of ${owner.name} (mode 0600), not a link. Nothing was changed.`;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!ownedRegularFile(stat, owner.uid, 0o600))
    throw new HubInstallError(problem);
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = fstatSync(fd);
    if (!ownedRegularFile(opened, owner.uid, 0o600) || opened.size > 65_536)
      throw new HubInstallError(problem);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export const tokenPathOf = (paths: HubInstallPaths, role: TokenRole): string =>
  ({
    hubRead: paths.hubReadToken,
    dispatcherRead: paths.dispatcherReadToken,
    publish: paths.publishToken,
  })[role];

export const tokenOwnerOf = (accounts: Accounts, role: TokenRole): Account =>
  role === "hubRead" ? accounts.hub : accounts.agents;

/** The saved token of one role, or undefined when there is none. */
export function readSavedToken(
  paths: HubInstallPaths,
  accounts: Accounts,
  role: TokenRole,
): string | undefined {
  const path = tokenPathOf(paths, role);
  const text = readPrivate(
    path,
    tokenOwnerOf(accounts, role),
    TOKEN_WHAT[role],
  );
  if (text === undefined) return undefined;
  const stored = parseToken(text);
  if (stored === undefined)
    throw new HubInstallError(
      `The saved ${TOKEN_WHAT[role]}, ${path}, does not hold one GitHub token. ${UNCHANGED} Delete the file, and the next run asks for the token.`,
    );
  return stored.token;
}

/** The Claude sign-in in agent.env, and whether the file holds only that. */
export function readSavedSignIn(
  paths: HubInstallPaths,
  agents: Account,
): { readonly token: string; readonly isAlone: boolean } | undefined {
  const text = readPrivate(paths.agentEnv, agents, "agent sign-in");
  if (text === undefined) return undefined;
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const token = lines
    .findLast((line) => line.startsWith(`${SIGN_IN}=`))
    ?.slice(SIGN_IN.length + 1)
    .trim();
  if (!token)
    throw new HubInstallError(
      `The saved agent sign-in, ${paths.agentEnv}, holds no ${SIGN_IN}. Nothing was changed. Delete the file, and the next run asks for the sign-in.`,
    );
  return { token, isAlone: lines.length === 1 };
}

/** agent.env, whole. */
export const agentEnvDocument = (token: string): string =>
  `${SIGN_IN}=${token}\n`;

/** Whether Codex has a private sign-in file. Another kind of file is refused. */
export function hasPrivateCodexAuth(authPath: string, agents: Account) {
  const existing = lstatSync(authPath, { throwIfNoEntry: false });
  if (existing === undefined) return false;
  if (!ownedRegularFile(existing, agents.uid, 0o600))
    throw new HubInstallError(
      "The Codex sign-in is not a private file of the agents' account (mode 0600)",
    );
  return true;
}

export function hasUsableCodexAuth(authPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(authPath, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.tokens)) return false;
    const { access_token: token, account_id: account } = parsed.tokens;
    if (typeof token !== "string" || typeof account !== "string" || !account)
      return false;
    const claims: unknown = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    if (!isRecord(claims) || typeof claims.exp !== "number") return false;
    if (!Number.isFinite(claims.exp)) return false;
    return claims.exp * 1_000 > Temporal.Now.instant().epochMilliseconds;
  } catch (error) {
    swallow(error, "an incomplete or unreadable Codex auth.json");
    return false;
  }
}

function repositoriesIn(document: unknown): GithubRepositoryIdentity[] {
  if (!isRecord(document) || !isRecord(document.sources)) return [];
  const { github } = document.sources;
  if (!isRecord(github) || !Array.isArray(github.repositories)) return [];
  return github.repositories.filter(isRecord).map((entry) => ({
    owner: String(entry.owner),
    ownerId: String(entry.ownerId),
    name: String(entry.name),
    repositoryId: String(entry.repositoryId),
  }));
}

const slugOf = ({
  owner,
  name,
}: Pick<GithubRepositoryIdentity, "owner" | "name">) => `${owner}/${name}`;

/** The one repository that the Hub's settings name, if they name one. */
export function repositoryOfHub(paths: HubInstallPaths): string | undefined {
  let document: unknown;
  try {
    document = readJson(paths.hubConfig);
  } catch (error) {
    swallow(error, "hub settings that this account cannot read");
    return undefined;
  }
  const [only, ...others] = repositoriesIn(document);
  return only === undefined || others.length > 0 ? undefined : slugOf(only);
}

/** What hub.json says of this repository. A Hub that has others and not this
 * one is refused: the installer prepares one repository on a machine. */
export function identityInHub(
  paths: HubInstallPaths,
  slug: string,
): GithubRepositoryIdentity | undefined {
  const known = repositoriesIn(readJson(paths.hubConfig));
  const found = known.find(
    (one) => slugOf(one).toLowerCase() === slug.toLowerCase(),
  );
  if (found === undefined && known.length > 0)
    throw new HubInstallError(
      `This Hub works on ${known.map(slugOf).join(", ")}, not on ${slug}. The installer prepares one repository on a machine. Nothing was changed.`,
    );
  return found;
}

function assertSameRepository(
  known: GithubRepositoryIdentity,
  answered: GithubRepositoryIdentity,
  what: string,
): void {
  if (
    known.repositoryId !== answered.repositoryId ||
    known.ownerId !== answered.ownerId
  )
    throw new HubInstallError(
      `The ${what} reaches another repository than the one this Hub works on: GitHub now has a different one under the name ${slugOf(known)}. ${UNCHANGED}`,
    );
}

/** Every answer but a 401 says nothing about the token, so it stops the run. */
function stopFor(error: unknown, what: string): HubInstallError {
  const reason = error instanceof Error ? error.message : String(error);
  const status = error instanceof GithubRefusal ? error.status : undefined;
  const moved =
    status !== undefined && status >= 300 && status < 400
      ? " The repository was renamed or moved to another owner. Give it its old name back: the Hub knows it by that name."
      : "";
  const access =
    status === 403 || status === 404
      ? " Look at GitHub whether the token may still read this repository, and run the same command again."
      : "";
  return new HubInstallError(
    `Stopped at the saved ${what}. ${reason}.${moved}${access} ${UNCHANGED}`,
  );
}

const isRefused = (error: unknown): boolean =>
  error instanceof GithubRefusal && error.status === 401;

interface Tested {
  readonly token: string | undefined;
  readonly report: SavedToken;
  readonly identity?: GithubRepositoryIdentity;
  readonly problem?: HubInstallError;
}

async function testToken(
  role: TokenRole,
  token: string | undefined,
  slug: string,
  options: GithubCheckOptions,
): Promise<Tested> {
  if (token === undefined) return { token, report: { state: "missing" } };
  try {
    const { identity, endsOn } = await checkTokenRole(
      role,
      token,
      parseRepositorySlug(slug),
      options,
    );
    const ends = endsOn === undefined ? {} : { endsOn };
    return { token, report: { state: "ok", ...ends }, identity };
  } catch (error) {
    const report = { state: "refused" } as const;
    return isRefused(error)
      ? { token, report }
      : { token, report, problem: stopFor(error, TOKEN_WHAT[role]) };
  }
}

/** Two roles may not share one token. GitHub takes it, so nothing replaces it. */
function assertDistinct(tested: Readonly<Record<TokenRole, Tested>>): void {
  for (const [at, role] of TOKEN_ROLES.entries())
    for (const other of TOKEN_ROLES.slice(at + 1)) {
      const { token, report } = tested[role];
      if (report.state === "ok" && token === tested[other].token)
        throw new HubInstallError(
          `The saved ${TOKEN_WHAT[role]} and ${TOKEN_WHAT[other]} are the same token, and each needs its own. ${UNCHANGED} Delete one of the two files, and the next run asks for that token.`,
        );
    }
}

async function testTokens(
  saved: Readonly<Record<TokenRole, string | undefined>>,
  slug: string,
  known: GithubRepositoryIdentity | undefined,
  options: GithubCheckOptions,
) {
  const test = (role: TokenRole) => testToken(role, saved[role], slug, options);
  const [hubRead, dispatcherRead, publish] = await Promise.all([
    test("hubRead"),
    test("dispatcherRead"),
    test("publish"),
  ]);
  const tested = { hubRead, dispatcherRead, publish };
  const problems = TOKEN_ROLES.flatMap(
    (role) => tested[role].problem?.message ?? [],
  );
  if (problems.length > 0) throw new HubInstallError(problems.join("\n"));
  assertDistinct(tested);
  let repository = known;
  for (const role of TOKEN_ROLES) {
    const { identity } = tested[role];
    if (identity === undefined) continue;
    repository ??= identity;
    assertSameRepository(repository, identity, `saved ${TOKEN_WHAT[role]}`);
  }
  return {
    repository,
    tokens: {
      hubRead: hubRead.report,
      dispatcherRead: dispatcherRead.report,
      publish: publish.report,
    },
  };
}

/** The tool that host.json names, or undefined without that file. */
function agentOfHost(
  paths: HubInstallPaths,
  agents: Account,
): string | undefined {
  const text = readPrivate(paths.hostConfig, agents, "host.json");
  if (text === undefined) return undefined;
  try {
    const host: unknown = JSON.parse(text);
    const runners = isRecord(host) ? host.runners : undefined;
    const runner: unknown = Array.isArray(runners) ? runners[0] : undefined;
    if (isRecord(runner) && typeof runner.kind === "string") return runner.kind;
  } catch (error) {
    swallow(error, "a host.json that is not JSON");
  }
  throw new HubInstallError(
    `${paths.hostConfig} names no agent tool. Nothing was changed.`,
  );
}

/** The tool that host.json names. Without that file, the one that has a sign-in. */
function readAgent(paths: HubInstallPaths, agents: Account) {
  const signIn = readSavedSignIn(paths, agents);
  const codexAuth = join(paths.codexHome, "auth.json");
  const hasCodexAuth = hasPrivateCodexAuth(codexAuth, agents);
  const fixed = agentOfHost(paths, agents);
  const signedIn = hasCodexAuth ? CODEX_NAME : undefined;
  const agent =
    fixed ?? (signIn === undefined ? signedIn : defaultHarness().name);
  const isSignedIn =
    agent === CODEX_NAME
      ? hasCodexAuth && hasUsableCodexAuth(codexAuth)
      : signIn !== undefined;
  return {
    ...(agent === undefined ? {} : { agent }),
    isAgentFixed: fixed !== undefined,
    agentSignIn: isSignedIn ? ("ok" as const) : ("missing" as const),
  };
}

export interface LookOptions extends GithubCheckOptions {
  readonly installed: string;
  /** The repository to test the tokens with, as owner/name. */
  readonly repository: string;
  readonly layout: HubInstallLayout;
  readonly paths: HubInstallPaths;
  readonly accounts: Accounts;
  readonly runner: Runner;
  readonly bun: string;
}

/** Test everything that an earlier run saved. This changes nothing. */
export async function lookAtSaved(options: LookOptions): Promise<SavedReport> {
  const { paths, accounts, runner, layout } = options;
  const slug = slugOf(parseRepositorySlug(options.repository));
  const known = identityInHub(paths, slug);
  const read = (role: TokenRole) => readSavedToken(paths, accounts, role);
  // Every file is looked at before the first question to GitHub.
  const saved = {
    hubRead: read("hubRead"),
    dispatcherRead: read("dispatcherRead"),
    publish: read("publish"),
  };
  const agent = readAgent(paths, accounts.agents);
  // The setup reads this one only after it has replaced a token.
  readPrivate(paths.publisherConfig, accounts.agents, "publisher.json");
  const { repository, tokens } = await testTokens(saved, slug, known, options);
  const tailscale = readTailscale(runner);
  const hub: HubSourceRunner = {
    installed: options.installed,
    bun: options.bun,
    layout,
    paths,
    hub: accounts.hub,
    runner,
  };
  return {
    schema: SCHEMA,
    ...(repository === undefined ? {} : { repository }),
    tokens,
    ...agent,
    isDashboardSettled:
      nameProblem(tailscale) === undefined && hasStanding(hub, tailscale.login),
    isJoinSettled: hasEnrollment(paths),
  };
}

/** Whether `next` may take the place of `old`: only once GitHub refuses the old
 * one, and only when the new one reaches the same repository. */
async function checkReplacement(
  role: TokenRole,
  { old, next }: { readonly old: string; readonly next: string },
  repository: GithubRepositoryIdentity,
  options: GithubCheckOptions,
): Promise<void> {
  const what = TOKEN_WHAT[role];
  const isOldRefused = await checkTokenRole(role, old, repository, options)
    .then(() => false)
    .catch((error: unknown) => {
      if (isRefused(error)) return true;
      throw stopFor(error, what);
    });
  if (!isOldRefused)
    throw new HubInstallError(
      `GitHub still takes the saved ${what}, so it was not replaced by the one you gave. ${UNCHANGED} To use the new one, delete the old token at GitHub and run the same command again.`,
    );
  const { identity } = await checkTokenRole(role, next, repository, options);
  assertSameRepository(repository, identity, `new ${what}`);
}

/** The secret that the job names, or the saved one where the job keeps it. */
function jobSecret(
  source: JobSecret,
  saved: string | undefined,
  what: string,
): string {
  if (source !== "saved")
    return readGithubTokenFile(source.path, `The ${what}`);
  if (saved === undefined)
    throw new HubInstallError(
      `The saved ${what} is gone. Run the same command again, and it asks for it`,
    );
  return saved;
}

/** Settle which secrets are written. Everything that can refuse one comes
 * before the first write, so a refusal leaves the saved ones as they are. */
export async function settleSecrets(
  job: AgentsJob,
  paths: HubInstallPaths,
  accounts: Accounts,
  github: GithubCheckOptions,
) {
  const repository =
    identityInHub(paths, `${job.repository.owner}/${job.repository.name}`) ??
    job.repository;
  const saved = (role: TokenRole) => readSavedToken(paths, accounts, role);
  const before = {
    hubRead: saved("hubRead"),
    dispatcherRead: saved("dispatcherRead"),
    publish: saved("publish"),
  };
  const wanted = (role: TokenRole) =>
    jobSecret(job.tokens[role], before[role], TOKEN_WHAT[role]);
  const tokens = distinctGithubTokens({
    hubRead: wanted("hubRead"),
    dispatcherRead: wanted("dispatcherRead"),
    publish: wanted("publish"),
  });
  const changed = TOKEN_ROLES.filter((role) => before[role] !== tokens[role]);
  for (const role of changed) {
    const old = before[role];
    if (old !== undefined)
      await checkReplacement(
        role,
        { old, next: tokens[role] },
        repository,
        github,
      );
  }
  const signInBefore = readSavedSignIn(paths, accounts.agents);
  const signIn =
    job.agentSignIn === undefined
      ? undefined
      : jobSecret(job.agentSignIn, signInBefore?.token, "agent sign-in");
  const isSignInNew = signIn !== undefined && signIn !== signInBefore?.token;
  if (isSignInNew && signInBefore?.isAlone === false)
    throw new HubInstallError(
      `${paths.agentEnv} holds more than the agent sign-in, and replacing it would lose the rest. Nothing was changed. Put the new sign-in into that file by hand.`,
    );
  return { tokens, changed, newSignIn: isSignInNew ? signIn : undefined };
}

const STATES: readonly unknown[] = ["ok", "missing", "refused"];

function savedToken(value: unknown): SavedToken {
  if (
    !isRecord(value) ||
    !STATES.includes(value.state) ||
    !(value.endsOn === undefined || typeof value.endsOn === "string")
  )
    throw new HubInstallError("The look at the saved tokens is not readable");
  return value as unknown as SavedToken;
}

/** The report as the root step printed it. */
export function parseSavedReport(stdout: string): SavedReport {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    swallow(error, "a report that is not JSON");
  }
  if (
    !isRecord(value) ||
    value.schema !== SCHEMA ||
    !isRecord(value.tokens) ||
    typeof value.isDashboardSettled !== "boolean" ||
    typeof value.isJoinSettled !== "boolean"
  )
    throw new HubInstallError("The look at the saved tokens is not readable");
  for (const role of TOKEN_ROLES) savedToken(value.tokens[role]);
  return value as unknown as SavedReport;
}

const dayOf = (day: string) =>
  Temporal.PlainDate.from(day).toLocaleString("en-GB", { dateStyle: "long" });

const capital = (text: string) => `${text[0]?.toUpperCase()}${text.slice(1)}`;

/** What an earlier run left, one line each. Nothing on a machine without any. */
export function describeSaved(report: SavedReport): readonly string[] {
  const { tokens, agent, agentSignIn } = report;
  const hasSome =
    agent !== undefined ||
    TOKEN_ROLES.some((role) => tokens[role].state !== "missing");
  if (!hasSome) return [];
  const tokenLines = TOKEN_ROLES.map((role) => {
    const { state, endsOn } = tokens[role];
    const what = capital(TOKEN_WHAT[role]);
    if (state === "missing") return `  --  ${what}: not saved yet`;
    if (state === "refused")
      return `  --  ${what}: GitHub refuses it (401). It has ended or was deleted`;
    return endsOn === undefined
      ? `  ok  ${what}: works. GitHub names no end`
      : `  ok  ${what}: works until ${dayOf(endsOn)}`;
  });
  return ["From an earlier run, tested at GitHub now:", ...tokenLines].concat(
    agent === undefined ? [] : [signInLine(agent, agentSignIn)],
  );
}

function signInLine(agent: string, state: SavedReport["agentSignIn"]): string {
  const label = harnesses().find(({ name }) => name === agent)?.label ?? agent;
  if (state === "missing") return `  --  ${label} sign-in: not there, or ended`;
  return agent === CODEX_NAME
    ? `  ok  ${label} sign-in: saved`
    : `  ok  ${label} sign-in: saved. Not tested, because a test uses your account. Its end is not known here. --agent-token-file replaces it`;
}

/** Whether a run with this report and no new option has a question left. */
export const isComplete = (report: SavedReport): boolean =>
  TOKEN_ROLES.every((role) => report.tokens[role].state === "ok") &&
  report.agent !== undefined &&
  report.agentSignIn === "ok" &&
  report.isDashboardSettled &&
  report.isJoinSettled;
