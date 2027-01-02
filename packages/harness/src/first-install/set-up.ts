// Scope: the first install on a machine, by the `jig` that the install script
// downloaded and checked (fetch.ts). It says what it will do, asks before it
// changes anything that was there, has each agent tool add the plugin from
// the same channel, installs this release, and runs one skill through the
// command it wrote. It installs no scheduled job and edits no shell profile.
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadedCopy } from "../doctor-tool.ts";
import type { InstallPlace } from "../install.ts";
import {
  checkCommandPath,
  commandPath,
  isDefaultHome,
  pathHint,
  TESTED_BUN,
} from "../path-command.ts";
import { PLUGIN_ID } from "../plugin-tools/harness-command.ts";
import {
  checkHarnesses,
  DEFAULT_SOURCE,
  type Harness,
  type HarnessRequest,
  updatable,
  upgradeHarnesses,
} from "../plugin-tools/harness.ts";
import {
  type InstallationRecord,
  recordPath,
  type RequestedTool,
} from "../record.ts";
import {
  errorName,
  exitCodeOf,
  guidance,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { open, parseJson, whole } from "../shape.ts";
import { TOOL_IDS, type ToolId } from "../tools.ts";
import { CHANNELS, type Channel } from "../trust/seen.ts";
import { bunLink, bunPlaceProblem, keepBun, wantsLink } from "./bun.ts";

const say = (line: string): void => console.log(line);

interface Asked {
  readonly release: string;
  readonly channel: Channel;
  readonly mainKey: string;
  readonly spareKey: string;
  /** The release came in a folder, so nothing is read from the network. */
  readonly isCarried: boolean;
  readonly bun: string | undefined;
  /** A Bun that the script downloaded, which goes into the Jig home. */
  readonly newBun: string | undefined;
  readonly isAgreed: boolean;
}

function asked(args: readonly string[]): Asked | undefined {
  const { values } = parseArgs({
    args: [...args],
    options: {
      release: { type: "string" },
      channel: { type: "string" },
      "main-key": { type: "string" },
      "spare-key": { type: "string" },
      carried: { type: "boolean", default: false },
      bun: { type: "string" },
      "new-bun": { type: "string" },
      yes: { type: "boolean", default: false },
    },
  });
  const channel = CHANNELS.find((each) => each === values.channel);
  const { release, bun } = values;
  const mainKey = values["main-key"];
  const spareKey = values["spare-key"];
  const newBun = values["new-bun"];
  return release === undefined ||
    channel === undefined ||
    mainKey === undefined ||
    spareKey === undefined ||
    (bun === undefined) === (newBun === undefined)
    ? undefined
    : {
        release,
        channel,
        mainKey,
        spareKey,
        isCarried: values.carried,
        bun,
        newBun,
        isAgreed: values.yes,
      };
}

/** An agent tool on this machine, and whether it has the plugin already. */
interface AgentTool {
  /** Its name in an installation record. */
  readonly id: ToolId;
  readonly harness: Harness;
  readonly program: string;
  readonly version: string | undefined;
  readonly follows: string | undefined;
}

const requestFor = (
  { harness, program }: Pick<AgentTool, "harness" | "program">,
  channel: Channel,
): HarnessRequest => ({
  // For a tool that knows no marketplace of Jig's. One that does keeps the address it has.
  source: `${DEFAULT_SOURCE}#${channel}`,
  explicit: false,
  defaulted: false,
  only: harness,
  programs: { [harness]: program },
});

/** What another program said of itself, as one short piece of plain text. */
const plain = (said: string | undefined): string | undefined =>
  said?.replace(/[\p{C}\p{Zl}\p{Zp}\p{M}]/gu, "").slice(0, 200);

function agentTools(channel: Channel): readonly AgentTool[] {
  return TOOL_IDS.flatMap((id) => {
    const harness = updatable(id);
    if (harness === undefined) return [];
    const program = Bun.which(harness);
    if (program === null) return [];
    const [found] = checkHarnesses(
      requestFor({ harness, program }, channel),
      () => undefined,
    );
    return [
      {
        id,
        harness,
        program,
        version: plain(found?.version),
        follows: plain(found?.follows),
      },
    ];
  });
}

/** What the install changes that was there before it. */
function changesTo(tools: readonly AgentTool[]): readonly string[] {
  const command = commandPath();
  return [
    ...(existsSync(command)
      ? [`${command}, which an earlier install wrote, is written again`]
      : []),
    ...tools
      .filter(({ version }) => version !== undefined)
      .map(
        ({ harness, version, follows }) =>
          `${harness} has ${PLUGIN_ID} ${version}, which is updated${follows === undefined ? "" : ` (it follows ${follows})`}`,
      ),
  ];
}

const TTY = "/dev/tty";

/** Asks on the terminal itself, since the script may be what standard input holds. Anything but yes is no. */
function agrees(question: string): Outcome<boolean> {
  let terminal: number;
  try {
    terminal = openSync(TTY, "r+");
  } catch {
    return refuse(
      "invalid-request",
      "something is there already and nobody can be asked, as there is no terminal. Add --yes to agree to it",
    );
  }
  try {
    writeSync(terminal, question);
    const bytes = Buffer.alloc(256);
    const answer = bytes
      .subarray(0, readSync(terminal, bytes))
      .toString("utf8")
      .trim();
    return ok(/^(?:y|yes)$/i.test(answer));
  } finally {
    closeSync(terminal);
  }
}

/** Why this machine cannot take the install, found before anything is changed. */
function problemHere(
  { home }: InstallPlace,
  newBun: string | undefined,
): Refusal | undefined {
  if (lstatSync(recordPath(home), { throwIfNoEntry: false }) !== undefined)
    return refuse(
      "invalid-request",
      "jig is installed here already; run jig upgrade",
    );
  const command = checkCommandPath(home);
  if (!command.ok) return command;
  return newBun === undefined ? undefined : bunPlaceProblem(home, newBun);
}

/** `git`, when it runs: on a Mac without the developer tools it stands there and does not. */
function gitHere(): Outcome<string> {
  const git = Bun.which("git");
  return git !== null && Bun.spawnSync([git, "--version"]).exitCode === 0
    ? ok(git)
    : refuse("dependency-unavailable", "jig needs git; install it first");
}

/** Has each tool add the plugin; those that did, as an install names them. */
function addPlugins(tools: readonly AgentTool[], channel: Channel) {
  const ready: RequestedTool[] = [];
  const failed: string[] = [];
  for (const tool of tools) {
    const { id, harness, program } = tool;
    const [result] = upgradeHarnesses(requestFor(tool, channel), say);
    try {
      const loaded = loadedCopy({ id, program }, false);
      if (
        loaded !== "unasked" &&
        loaded?.enabled === true &&
        result?.outcome !== "failed"
      )
        ready.push({ id, pluginRoot: loaded.directory, program });
      else failed.push(harness);
    } catch (error) {
      console.error(
        `jig: ${harness}: ${error instanceof Error ? error.message : errorName(error)}`,
      );
      failed.push(harness);
    }
  }
  return { ready, failed };
}

/** What `code-stats --json` says of a project, as far as it is read here. */
const STATS = open({ totals: open({ files: whole(0) }) });

/** Runs a skill through the installed command on a small project of its own: whether the command, the release and its plugin work together. */
function trySkill(git: string): boolean {
  const project = mkdtempSync(join(tmpdir(), "jig-first-skill-"));
  try {
    const run = (command: string[]) =>
      Bun.spawnSync(command, {
        cwd: project,
        stdio: ["ignore", "pipe", "inherit"],
      });
    writeFileSync(join(project, "hello.js"), 'console.log("hello");\n');
    const isReady =
      run([git, "init", "-q"]).exitCode === 0 &&
      run([git, "add", "hello.js"]).exitCode === 0;
    const stats = run([
      commandPath(),
      "skill",
      "code-stats",
      "code-stats",
      "--json",
    ]);
    const counted = parseJson(stats.stdout.toString(), STATS, "code-stats");
    return (
      isReady &&
      stats.exitCode === 0 &&
      counted.ok &&
      counted.value.totals.files === 1
    );
  } catch {
    return false;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function refused(refusal: Refusal): number {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
}

/** What will happen, for a person to read before it does. */
function plan(
  { channel, isCarried, newBun }: Asked,
  tools: readonly AgentTool[],
  { home }: InstallPlace,
  withLink: boolean,
): void {
  say(`\nThis installs jig in ${home}, with the command ${commandPath()}.`);
  if (newBun !== undefined)
    say(
      `Bun ${TESTED_BUN} goes into ${join(home, "bun")}${withLink ? `, with the link ${bunLink()}` : ""}.`,
    );
  const added = tools.filter(({ version }) => version === undefined);
  if (isCarried)
    say("No agent tool gets the plugin, as that comes from the network.");
  else if (tools.length === 0)
    say("Neither claude nor codex is here, so no tool gets the plugin.");
  for (const { harness } of added)
    say(`${harness} adds the plugin ${PLUGIN_ID} from the channel ${channel}.`);
  say("No scheduled job is installed, and no shell profile is changed.");
}

/** Whether the person agrees to change what is here already. With nothing to change, nobody is asked. */
function agreedTo(
  changes: readonly string[],
  isAgreed: boolean,
): Outcome<boolean> {
  if (changes.length === 0) return ok(true);
  say("It changes what is here already:");
  for (const change of changes) say(`  - ${change}`);
  return isAgreed ? ok(true) : agrees("Go on? [y/N] ");
}

/** Says what is installed now, and what is left for the person to do. */
function sayInstalled(
  { harness, sequence }: InstallationRecord,
  isWorking: boolean,
  failed: readonly string[],
): void {
  say(
    isWorking
      ? `jig ${harness.version} (release ${sequence}) is installed, and its skill code-stats ran.`
      : `jig ${harness.version} (release ${sequence}) is installed, but its skill code-stats did not run. jig doctor says more.`,
  );
  const hint = pathHint();
  if (hint !== undefined) say(hint);
  for (const tool of failed)
    say(
      `${tool} did not get the plugin; what it said is above. Repair that, then give the plugin's own install command for ${tool}.`,
    );
  say(
    "Before a skill publishes anything, name the owners of your repositories: https://github.com/jig-harness/jig/blob/main/packages/README.md#without-a-hub",
  );
}

export async function firstInstall(
  args: readonly string[],
  place: InstallPlace,
): Promise<number> {
  const request = asked(args);
  if (request === undefined)
    return refused(
      refuse("invalid-request", "only Jig's install script gives this command"),
    );
  const { channel, newBun } = request;
  const problem = problemHere(place, newBun);
  if (problem !== undefined) return refused(problem);
  const git = gitHere();
  if (!git.ok) return refused(git);
  const tools = request.isCarried ? [] : agentTools(channel);
  const withLink =
    newBun !== undefined && isDefaultHome(place.home) && wantsLink();
  plan(request, tools, place, withLink);
  const agreed = agreedTo(changesTo(tools), request.isAgreed);
  if (!agreed.ok) return refused(agreed);
  if (!agreed.value) {
    say("Nothing was changed.");
    return 1;
  }
  const { ready, failed } = addPlugins(tools, channel);
  const kept =
    newBun === undefined ? undefined : keepBun(place.home, newBun, withLink);
  const gh = Bun.which("gh");
  const { install } = await import("../install.ts");
  const installed = await install(
    {
      release: request.release,
      key: { text: request.mainKey },
      follow: {
        channel,
        spare: { text: request.spareKey },
        isFresh: !request.isCarried,
      },
      tools: ready,
      programs: gh === null ? { git: git.value } : { git: git.value, gh },
      forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
      bun: kept?.path ?? request.bun,
    },
    place,
  );
  if (!installed.ok) {
    kept?.takeBack();
    const code = refused(installed);
    for (const { id } of ready)
      process.stderr.write(
        `jig: ${updatable(id) ?? id} keeps the plugin ${PLUGIN_ID}, which it added or updated before this. The same install command goes on from there\n`,
      );
    return code;
  }
  const { record, jobs } = installed.value;
  const { printResults } = await import("../machine-files.ts");
  printResults(jobs);
  const isWorking = trySkill(git.value);
  sayInstalled(record, isWorking, failed);
  return isWorking && failed.length === 0 ? 0 : 1;
}
