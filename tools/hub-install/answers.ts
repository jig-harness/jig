// Scope: the questions asked while a new hub waits before admitting work.
// Answers and pasted secrets are collected as the installing person; pasted
// values are staged as private files and only their paths reach the
// privileged step.
import { createInterface } from "node:readline/promises";
import { lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  harnesses,
  harnessNamed,
} from "../../plugin/shared/agent-harness/index.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { removeStagingFiles } from "./commands.ts";
import {
  type AgentsJob,
  type GithubRepositoryIdentity,
  type GithubTokens,
  type JobSecret,
  checkGithubToken,
  defaultStageDirectory,
  ensureStageDirectory,
  parseRepositorySlug,
  readGithubTokenFile,
  type SecretSource,
  TOKEN_ROLES,
  TOKEN_WHAT,
  type TokenRole,
  validateGithubTokens,
  writePrivateStageFile,
  writeStageFile,
} from "./credentials.ts";
import type { SavedReport } from "./saved.ts";
import { HubInstallError } from "./staging.ts";

export interface Prompter {
  ask(question: string): Promise<string>;
  secret(question: string): Promise<string>;
}

export interface TokenInput {
  readonly file?: string;
  readonly token?: string;
}

export interface CollectAgentsOptions {
  readonly installed: string;
  readonly repository?: string;
  readonly hubRead?: TokenInput;
  readonly dispatcherRead?: TokenInput;
  readonly publish?: TokenInput;
  readonly agent?: string;
  readonly availableAgents?: readonly string[];
  readonly agentSignIn?: TokenInput;
  /** What the root step found of an earlier run. */
  readonly saved?: SavedReport;
  readonly stageDir?: string;
  readonly fetch?: typeof fetch;
  readonly prompter?: Prompter;
}

/** Throw away what was typed before now. An answer counts only for a question
 * that the person has seen, and the build before it takes long enough to type
 * in. Lines already entered wait in the terminal, which hands them over at
 * once. Call it only right before a question: a run in the background that
 * touches the terminal stands still. */
async function forgetTypedAhead(stdin = process.stdin): Promise<void> {
  if (!stdin.isTTY) return;
  let isCancelled = false;
  const drop = (typed: Buffer) => {
    // Ctrl-C, which is a character like any other while the terminal is raw.
    isCancelled ||= typed.includes(3);
  };
  stdin.setRawMode(true);
  stdin.on("data", drop);
  stdin.resume();
  try {
    await Bun.sleep(100);
  } finally {
    stdin.off("data", drop);
    stdin.pause();
    stdin.setRawMode(false);
  }
  if (isCancelled) throw new HubInstallError("Cancelled");
}

function terminalPrompter(): Prompter {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const ask = async (question: string): Promise<string> => {
    await forgetTypedAhead();
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  const secret = async (question: string): Promise<string> => {
    await forgetTypedAhead();
    stdout.write(question);
    if (stdin.isTTY && typeof stdin.setRawMode === "function") {
      stdin.setRawMode(true);
      stdin.resume();
      let value = "";
      try {
        return await new Promise<string>((resolve, reject) => {
          const onData = (chunk: Buffer) => {
            for (const character of chunk.toString("utf8")) {
              if (character === "\r" || character === "\n") {
                cleanup();
                stdout.write("\n");
                resolve(value);
                return;
              }
              if (character === "\u0003") {
                cleanup();
                reject(new HubInstallError("Cancelled"));
                return;
              }
              if (character === "\u007f" || character === "\b") {
                value = value.slice(0, -1);
                continue;
              }
              value += character;
            }
          };
          const cleanup = () => {
            stdin.off("data", onData);
            stdin.setRawMode(false);
            stdin.pause();
          };
          stdin.on("data", onData);
        });
      } finally {
        if (stdin.isTTY) stdin.setRawMode(false);
      }
    }
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      return (await rl.question("")).trim();
    } finally {
      rl.close();
      stdout.write("\n");
    }
  };
  return { ask, secret };
}

export function agentChoices() {
  const first = harnesses()[0];
  if (first === undefined)
    throw new HubInstallError("No agent harness is registered");
  const codex = harnessNamed(CODEX_NAME);
  if (codex === null)
    throw new HubInstallError("The agent harness registry has no second tool");
  return [first, codex] as const;
}

export function chosenHarness(
  value: string,
  choices: readonly ReturnType<typeof agentChoices>[number][] = agentChoices(),
) {
  const wanted = value.trim().toLowerCase();
  const found = choices.find(
    (harness) =>
      harness.name.toLowerCase() === wanted ||
      harness.program.toLowerCase() === wanted ||
      harness.label.toLowerCase() === wanted,
  );
  if (found === undefined)
    throw new HubInstallError(
      `The agent must be one of ${choices.map((harness) => harness.label).join(" or ")}`,
    );
  return found;
}

function secretsDirectory(stageDir: string): string {
  const dir = join(stageDir, "secrets");
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  const uid = process.getuid?.() ?? 0;
  if (existing !== undefined) {
    if (
      !existing.isDirectory() ||
      existing.isSymbolicLink() ||
      existing.uid !== uid ||
      (existing.mode & 0o777) !== 0o700
    )
      throw new HubInstallError(
        `${dir} must be your private staging directory (mode 0700)`,
      );
    return dir;
  }
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

interface ChosenToken {
  readonly token: string;
  readonly source: SecretSource;
}

async function chooseToken(
  input: TokenInput | undefined,
  what: string,
  question: string,
  stageDir: string,
  prompter: Prompter | undefined,
  option: string,
): Promise<ChosenToken> {
  if (input?.file !== undefined) {
    return {
      token: readGithubTokenFile(input.file, what),
      source: { path: input.file, staged: false },
    };
  }
  if (input?.token !== undefined) {
    const token = checkGithubToken(input.token, what);
    const path = writeStageFile(secretsDirectory(stageDir), `${token}\n`, {
      mode: 0o600,
    });
    return { token, source: { path, staged: true } };
  }
  if (prompter === undefined)
    throw new HubInstallError(
      `${what} is needed, and there is no terminal to ask for it: pass its secret file with ${option}`,
    );
  const answer = await prompter.secret(question);
  const token = checkGithubToken(answer, what);
  const path = writeStageFile(secretsDirectory(stageDir), `${token}\n`, {
    mode: 0o600,
  });
  return { token, source: { path, staged: true } };
}

export function cleanupStagedAgents(stageDir: string): void {
  removeStagingFiles(stageDir);
  removeStagingFiles(join(stageDir, "secrets"));
  rmSync(join(stageDir, "agents-job.json"), { force: true });
}

export interface CollectedAgents {
  readonly jobPath: string;
  readonly job: AgentsJob;
  readonly stageDir: string;
}

export function prompterFor(
  options: Pick<CollectAgentsOptions, "prompter">,
  isTTY = Boolean(process.stdin.isTTY),
): Prompter | undefined {
  return options.prompter ?? (isTTY ? terminalPrompter() : undefined);
}

/** The repository, as owner/name: the one named, the one this Hub works on
 * already, or the answer. */
export async function chooseRepository(
  named: string | undefined,
  ofHub: string | undefined,
  prompter: Prompter | undefined,
): Promise<string> {
  let text = named?.trim() || ofHub;
  if (!text) {
    if (prompter === undefined)
      throw new HubInstallError(
        "The repository is needed, and there is no terminal to ask for it: pass owner/name with --repository",
      );
    text = await prompter.ask("Repository to work on (owner/name): ");
  }
  const { owner, name } = parseRepositorySlug(text);
  return `${owner}/${name}`;
}

const TOKEN_INPUTS = {
  hubRead: { question: "Hub read token", option: "--hub-token-file" },
  dispatcherRead: {
    question: "Dispatcher read token",
    option: "--dispatcher-token-file",
  },
  publish: { question: "Publishing token", option: "--publish-token-file" },
} as const satisfies Record<TokenRole, object>;

/** The tokens of the job: a saved one that GitHub takes stays and is not asked
 * for, and the others are asked for and checked. */
async function collectGithubTokens(
  options: CollectAgentsOptions,
  slug: { readonly owner: string; readonly name: string },
  stageDir: string,
  prompter: Prompter | undefined,
): Promise<{
  readonly repository: GithubRepositoryIdentity;
  readonly sources: AgentsJob["tokens"];
}> {
  const { saved } = options;
  const chosen: Partial<Record<TokenRole, ChosenToken>> = {};
  const source = async (role: TokenRole): Promise<JobSecret> => {
    const given = options[role];
    const state = saved?.tokens[role].state;
    if (given === undefined && state === "ok") return "saved";
    const { question, option } = TOKEN_INPUTS[role];
    const token = await chooseToken(
      given,
      `The ${TOKEN_WHAT[role]}`,
      `${state === "refused" ? `New ${TOKEN_WHAT[role]}` : question} (hidden): `,
      stageDir,
      prompter,
      option,
    );
    chosen[role] = token;
    return token.source;
  };
  const sources = {
    hubRead: await source("hubRead"),
    dispatcherRead: await source("dispatcherRead"),
    publish: await source("publish"),
  };
  const given = Object.fromEntries(
    TOKEN_ROLES.flatMap((role) => {
      const token = chosen[role]?.token;
      return token === undefined ? [] : [[role, token]];
    }),
  ) as Partial<GithubTokens>;
  const { repository } = await validateGithubTokens(
    `${slug.owner}/${slug.name}`,
    given,
    options.fetch === undefined ? {} : { fetch: options.fetch },
    saved?.repository,
  );
  return { repository, sources };
}

/** The agent tool: the one named, the one of an earlier run, or the answer. */
async function chooseAgent(
  { agent, saved }: CollectAgentsOptions,
  choices: readonly ReturnType<typeof agentChoices>[number][],
  first: ReturnType<typeof agentChoices>[number],
  prompter: Prompter | undefined,
) {
  const given = agent?.trim();
  if (given) {
    const chosen = chosenHarness(given, choices);
    if (saved?.isAgentFixed && saved.agent !== chosen.name)
      throw new HubInstallError(
        `The agents of this machine use another tool than ${chosen.label} already, and this installer does not change that. Nothing was changed.`,
      );
    return chosen;
  }
  if (saved?.agent !== undefined) return chosenHarness(saved.agent, choices);
  const answer = prompter
    ? await prompter.ask(
        `Agent tool (${choices.map((one) => one.label).join(" or ")}) [${first.label}]: `,
      )
    : "";
  return answer.trim() === "" ? first : chosenHarness(answer, choices);
}

async function collectAgentAnswer(
  options: CollectAgentsOptions,
  stageDir: string,
  prompter: Prompter | undefined,
) {
  const registered = agentChoices();
  const choices = registered.filter(
    ({ name }) => options.availableAgents?.includes(name) ?? true,
  );
  const first = choices[0];
  if (first === undefined)
    throw new HubInstallError("No agent CLI passed preflight");
  const agent = await chooseAgent(options, choices, first, prompter);
  if (agent.name === registered[0].name) {
    if (
      options.agentSignIn === undefined &&
      options.saved?.agent === agent.name &&
      options.saved.agentSignIn === "ok"
    )
      return { agent: agent.name, agentSignIn: "saved" as const };
    const { source } = await chooseToken(
      options.agentSignIn,
      "The agent sign-in",
      "Paste the agent setup token (hidden): ",
      stageDir,
      prompter,
      "--agent-token-file",
    );
    return { agent: agent.name, agentSignIn: source };
  }
  if (options.agentSignIn?.file !== undefined)
    throw new HubInstallError(
      `The ${agent.label} sign-in is completed by device login, not a token file`,
    );
  return { agent: agent.name, agentSignIn: undefined };
}

/** Ask the session's questions, check the answers and write the job file
 * whose paths the privileged step reads. */
export async function collectAgentsJob(
  options: CollectAgentsOptions,
): Promise<CollectedAgents> {
  const stageDir = options.stageDir ?? defaultStageDirectory();
  ensureStageDirectory(stageDir);
  cleanupStagedAgents(stageDir);
  try {
    const prompter = prompterFor(options);
    const slug = parseRepositorySlug(
      await chooseRepository(options.repository, undefined, prompter),
    );
    const github = await collectGithubTokens(options, slug, stageDir, prompter);
    const { agent, agentSignIn } = await collectAgentAnswer(
      options,
      stageDir,
      prompter,
    );
    const job: AgentsJob = {
      schema: "jig-hub-install-agents/v1",
      installed: options.installed,
      repository: github.repository,
      tokens: github.sources,
      agent,
      ...(agentSignIn === undefined ? {} : { agentSignIn }),
      stageDir,
      installerUid: process.getuid?.() ?? 0,
      installerGid: process.getgid?.() ?? 0,
    };
    const jobPath = join(stageDir, "agents-job.json");
    writePrivateStageFile(
      jobPath,
      `${JSON.stringify(job, null, 2)}\n`,
      job.installerUid,
      job.installerGid,
    );
    return { jobPath, job, stageDir };
  } catch (error) {
    cleanupStagedAgents(stageDir);
    throw error;
  }
}

export const collectAnswers = collectAgentsJob;
export const stageAgentsJob = collectAgentsJob;
export const cleanStaging = cleanupStagedAgents;
