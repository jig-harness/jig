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
  checkGithubToken,
  defaultStageDirectory,
  ensureStageDirectory,
  parseRepositorySlug,
  readGithubTokenFile,
  type SecretSource,
  validateGithubTokens,
  writePrivateStageFile,
  writeStageFile,
} from "./credentials.ts";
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
  readonly stageDir?: string;
  readonly fetch?: typeof fetch;
  readonly prompter?: Prompter;
}

function terminalPrompter(): Prompter {
  const stdin = process.stdin;
  const stdout = process.stdout;
  const ask = async (question: string): Promise<string> => {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  const secret = async (question: string): Promise<string> => {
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

async function chooseToken(
  input: TokenInput | undefined,
  what: string,
  question: string,
  stageDir: string,
  prompter: Prompter | undefined,
  allowEmpty = false,
): Promise<
  { readonly token: string; readonly source: SecretSource } | undefined
> {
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
  if (prompter === undefined) {
    if (allowEmpty) return undefined;
    throw new HubInstallError(`${what} is needed: pass its secret file`);
  }
  const answer = await prompter.secret(question);
  if (answer.trim() === "" && allowEmpty) return undefined;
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

async function readRepositoryAnswer(
  repository: string | undefined,
  prompter: Prompter | undefined,
) {
  let text = repository?.trim();
  if (!text) {
    if (prompter === undefined)
      throw new HubInstallError("The repository is needed: pass owner/name");
    text = await prompter.ask("Repository to work on (owner/name): ");
  }
  return parseRepositorySlug(text);
}

async function collectGithubTokens(
  options: CollectAgentsOptions,
  repository: { readonly owner: string; readonly name: string },
  stageDir: string,
  prompter: Prompter | undefined,
) {
  const hub = await chooseToken(
    options.hubRead,
    "The hub read token",
    "Hub read token (hidden): ",
    stageDir,
    prompter,
  );
  const dispatcher = await chooseToken(
    options.dispatcherRead,
    "The dispatcher read token",
    "Dispatcher read token (hidden): ",
    stageDir,
    prompter,
  );
  const publish = await chooseToken(
    options.publish,
    "The publishing token",
    "Publishing token (hidden): ",
    stageDir,
    prompter,
  );
  if (!hub || !dispatcher || !publish)
    throw new HubInstallError("The three GitHub tokens are needed");
  const validated = await validateGithubTokens(
    `${repository.owner}/${repository.name}`,
    {
      hubRead: hub.token,
      dispatcherRead: dispatcher.token,
      publish: publish.token,
    },
    options.fetch === undefined ? {} : { fetch: options.fetch },
  );
  return {
    repository: validated.repository,
    sources: {
      hubRead: hub.source,
      dispatcherRead: dispatcher.source,
      publish: publish.source,
    },
  };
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
  let agentText = options.agent?.trim();
  if (!agentText) {
    const answer = prompter
      ? await prompter.ask(
          `Agent tool (${choices.map((one) => one.label).join(" or ")}) [${first.label}]: `,
        )
      : "";
    agentText = answer.trim() === "" ? first.name : answer;
  }
  const agent = chosenHarness(agentText, choices);
  if (agent.name === registered[0].name) {
    const agentSignIn = await chooseToken(
      options.agentSignIn,
      "The agent sign-in",
      "Paste the agent setup token (hidden): ",
      stageDir,
      prompter,
    );
    if (agentSignIn === undefined)
      throw new HubInstallError("The agent sign-in is needed");
    return { agent: agent.name, agentSignIn: agentSignIn.source };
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
    const slug = await readRepositoryAnswer(options.repository, prompter);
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
