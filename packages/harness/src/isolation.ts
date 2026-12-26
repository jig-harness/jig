// Scope: the isolation a managed agent runs in, built for one attempt. It
// belongs to the harness and not to the dispatcher, because the program that
// starts the agent is the only one that can check what it starts it in: a
// dispatcher that forgot a step could not be told from one that did not.
// The agent sees the system's programs, the repository's mise-pinned tools that
// the host has, the attempt's own directories, a home of its own and a git
// directory of its own, and reaches its model's hosts through the harness
// alone. Linux with bubblewrap is the one way there is; anywhere else managed
// work on such a tool is refused.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { TestPostgres } from "@jig/protocol/contract";
import {
  describePinnedTools,
  type PinnedToolInstall,
  resolvePinnedTools,
} from "@jig/protocol/pinned-tools";
import type { AgentEnd } from "./agent.ts";
import { basePinnedTools } from "./base-pinned-tools.ts";
import {
  AGENT_HOME,
  type Environment,
  isolatedEnv,
  isolatedPath,
} from "./agent-env.ts";
import {
  GATEWAY_CERTIFICATE,
  HOST_PORT,
  ANTIGRAVITY_PROFILE_ENV,
  antigravityHome,
  antigravityHostsOf,
  createAntigravitySettingsFile,
} from "./antigravity.ts";
import type { CheckedOut } from "./checkout.ts";
import { codexUrlOf, openCodexGateway } from "./codex-gateway.ts";
import { type CodexLook, lookAtCodex } from "./codex-sign-in.ts";
import { writeGitView } from "./git-view.ts";
import { ISOLATED_COMMAND } from "./isolated-agent.ts";
import {
  exposedPrivate,
  MERGE_ISOLATION_INSIDE,
} from "./merge-isolation-inside.ts";
import {
  type Expected,
  GATEWAY,
  HARNESS,
  identityAt,
  namespacesHere,
  OBJECTS,
  type Place,
  UNRELATED,
  VERIFIED,
} from "./isolation-check.ts";
import { isCodexTool } from "./clients/types.ts";
import { openGoogleGateway } from "./google-account.ts";
import { certificateIn } from "./held-hosts.ts";
import { modelHostOf, openHeldGateway } from "./model-gateway.ts";
import {
  isOpencodeGoBaseUrl,
  lookAtOpencodeUsage,
  OPENCODE_CONFIG_DIR,
  OPENCODE_KEY_FILE_ENV,
  opencodeAllowedHosts,
  opencodeBaseUrlOf,
  opencodeConfigContent,
  opencodeExtraHostsOf,
  opencodeProviderOf,
  readOpencodeKey,
  writeOpencodePolicyDir,
} from "./opencode.ts";
import { openOpencodeGateway } from "./opencode-gateway.ts";
import type { Prepared } from "./prepare.ts";
import type { InstallationRecord, InstalledTool } from "./record.ts";
import {
  errorName,
  limitReached,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import { isolatedTool, type ToolId } from "./tools.ts";
import type { PassedAnswer } from "./usage-meters.ts";

/** Taken from the system's own directory, and only while root alone can change it. */
const BUBBLEWRAP = "/usr/bin/bwrap";

/** The system's files that programs need to start, name a user, check a certificate and tell the time. */
const SYSTEM_FILES = [
  "/etc/alternatives",
  "/etc/group",
  "/etc/ld.so.cache",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/ssl/certs",
];
const SYSTEM_TOPS = ["/bin", "/lib", "/lib32", "/lib64", "/sbin"];

const PRIVATE_IN_HOME = [
  ".aws",
  ".claude",
  ".claude.json",
  ".codex",
  ".config/gh",
  ".config/git",
  ".config/opencode",
  ".docker",
  ".git-credentials",
  ".gitconfig",
  ".gnupg",
  ".jig/dispatcher",
  ".jig/harness/installation.json",
  ".kube",
  ".local/share/opencode",
  ".netrc",
  ".npmrc",
  ".ssh",
];
const PRIVATE_ON_HOST = [
  "/run/containerd",
  "/run/dbus",
  "/run/docker.sock",
  "/run/podman",
  "/run/systemd",
  "/run/user",
  "/var/run",
];
const PRIVATE_NAMED = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GH_CONFIG_DIR",
  "JIG_HOME",
  OPENCODE_KEY_FILE_ENV,
  "SSH_AUTH_SOCK",
  "XDG_RUNTIME_DIR",
];

/** What is put into the isolation: a place, and the host's path it shows when it shows one. */
interface Shown extends Place {
  readonly from?: string;
}

/** An isolation that is built and not yet entered. */
export interface Isolation {
  /** The program and arguments that start `program` inside it, after the merge
   * of a commit into the checkout was started there if one is named. */
  enter(
    program: string,
    args: readonly string[],
    merge?: string,
  ): { readonly program: string; readonly args: readonly string[] };
  readonly env: Readonly<Record<string, string>>;
  /** Why the model's service turned the agent away when it was last asked, where the harness hears it. */
  refusal(): Refusal | undefined;
  /** Whether the agent's account was looked up, before which it does no work, where the harness sees that. */
  isSignedIn(): boolean;
  /** The `host:port`s the agent asked for and was refused, where the harness keeps them. */
  refusedHosts(): readonly string[];
  /** The settings file the tool is started with, for a tool that takes one. */
  readonly settingsFile?: string | undefined;
  /** Secrets read outside isolation that must still be redacted from stderr and rejected in output. */
  readonly secrets?: readonly string[] | undefined;
  /** Closes the way to the model. The directory it was built in is the attempt's to remove. */
  end(): void;
}

const unavailable = (reason: string) =>
  refuse("dependency-unavailable", reason);

function bubblewrapProblem(): string | undefined {
  if (process.platform !== "linux")
    return `it is built on Linux alone, and this is ${process.platform}`;
  try {
    const { uid, mode } = statSync(BUBBLEWRAP);
    return uid === 0 && (mode & 0o022) === 0
      ? undefined
      : `${BUBBLEWRAP} can be changed by others than root`;
  } catch (error) {
    return `bubblewrap is needed at ${BUBBLEWRAP} (${errorName(error)})`;
  }
}

/** The places of the person and the host that an agent must never find. */
function privatePlacesOf(env: Environment): string[] {
  const home = env.HOME || homedir();
  const named = PRIVATE_NAMED.flatMap((name) => env[name] || []);
  return [
    ...PRIVATE_IN_HOME.map((name) => join(home, name)),
    ...PRIVATE_ON_HOST,
    ...named.filter((path) => path.startsWith("/")),
  ];
}

/** The sign-ins an isolated tool is given: what must reach no log and no proposal. */
export const signInsOf = (tool: ToolId, env: Environment): string[] =>
  (isolatedTool(tool)?.signIn ?? []).flatMap((name) => env[name] || []);

const isLink = (path: string): boolean => lstatSync(path).isSymbolicLink();

/** The system's own directories at the top: as links where the host has links. */
function systemTops(): { links: string[]; shown: Shown[] } {
  const there = SYSTEM_TOPS.filter((path) => existsSync(path));
  return {
    links: there.filter(isLink),
    shown: ["/usr", ...there.filter((path) => !isLink(path))].map((at) => ({
      at,
      access: "system",
      from: at,
    })),
  };
}

/** The programs beside the tool's own that it cannot work without. */
const helpersOf = ({ id, program }: InstalledTool): string[] =>
  (isolatedTool(id)?.helpers ?? []).map((name) => join(dirname(program), name));

/** Where everything of the attempt is found inside, each at the path it has outside. */
type IsolationInputs = Pick<Prepared, "tool" | "workspace" | "outputDir"> & {
  readonly testPostgres?: TestPostgres;
  /** The commit whose mise files name the pinned tools, when not the checked-out one. */
  readonly baseCommit?: string;
};

function shownFor(
  prepared: IsolationInputs,
  snapshotPath: string,
  binding: CheckedOut,
  harness: string,
  scratch: string,
  pinned: readonly PinnedToolInstall[],
): Shown[] {
  const { workspace, outputDir, tool } = prepared;
  const readOnly = (at: string, from = at): Shown => ({
    at,
    access: "read-only",
    from,
  });
  const dotGit = join(workspace, ".git");
  return [
    ...SYSTEM_FILES.filter((path) => existsSync(path)).map((at) =>
      readOnly(at),
    ),
    { at: "/proc", access: "processes" },
    { at: "/dev", access: "devices" },
    { at: "/tmp", access: "scratch" },
    // Antigravity's home holds its sign-in, which the harness puts there.
    tool.id === "antigravity"
      ? { at: AGENT_HOME, access: "writable", from: join(scratch, "home") }
      : { at: AGENT_HOME, access: "scratch" },
    ...(tool.id === "antigravity" ? [readOnly(join(scratch, "agy"))] : []),
    // Codex's gateway admits no tunnel, so it has no certificate to trust.
    ...(isCodexTool(tool.id)
      ? []
      : [readOnly(GATEWAY_CERTIFICATE, certificateIn(scratch))]),
    ...(tool.id === "opencode"
      ? [readOnly(OPENCODE_CONFIG_DIR, join(scratch, "opencode-config"))]
      : []),
    readOnly(HARNESS, harness),
    readOnly(GATEWAY, join(scratch, "model.sock")),
    readOnly(OBJECTS, join(binding.commonDir, "objects")),
    readOnly(tool.program),
    ...helpersOf(tool).map((at) => readOnly(at)),
    ...pinned.map((one) => readOnly(one.at, one.installDir)),
    readOnly(tool.pluginRoot),
    readOnly(snapshotPath),
    { at: workspace, access: "writable", from: workspace },
    { at: outputDir, access: "writable", from: outputDir },
    { at: binding.commonDir, access: "writable", from: join(scratch, "git") },
    // A linked worktree's `.git` is a file that says where its repository is.
    ...(binding.commonDir === dotGit ? [] : [readOnly(dotGit)]),
  ];
}

const depth = ({ at }: Place): number => at.split(sep).length;

function mountArgs({ at, access, from }: Shown): string[] {
  if (access === "processes") return ["--proc", at];
  if (access === "devices") return ["--dev", at];
  if (from === undefined) return ["--tmpfs", at];
  return [access === "writable" ? "--bind" : "--ro-bind", from, at];
}

/** The arguments that build the isolation, up to the program to start in it. */
const bubblewrapArgs = (
  links: readonly string[],
  shown: readonly Shown[],
  cwd: string,
): string[] => [
  "--unshare-all",
  "--unshare-user",
  "--disable-userns",
  "--die-with-parent",
  ...["--cap-drop", "ALL"],
  ...links.flatMap((at) => ["--symlink", readlinkSync(at), at]),
  // A place inside another one is put there after it.
  ...shown.toSorted((a, b) => depth(a) - depth(b)).flatMap(mountArgs),
  ...["--remount-ro", "/"],
  ...["--chdir", cwd],
];

/** Check the same namespace and system mounts used to start a managed agent. */
export async function mergeIsolationProbe(
  origin: string,
  paths: readonly string[],
) {
  if (
    bubblewrapProblem() ||
    paths.length > 3 ||
    paths.some((path) => !path.startsWith("/") || !existsSync(path))
  )
    return false;
  const { links, shown } = systemTops();
  const mounts: Shown[] = [
    ...shown,
    ...SYSTEM_FILES.filter(existsSync).map(
      (at): Shown => ({
        at,
        from: at,
        access: "read-only",
      }),
    ),
    { at: "/proc", access: "processes" },
    { at: "/dev", access: "devices" },
    { at: "/tmp", access: "scratch" },
    { at: AGENT_HOME, access: "scratch" },
    { at: HARNESS, from: process.execPath, access: "read-only" },
  ];
  const processNamespace = readlinkSync("/proc/self/ns/net");
  const probe = Bun.spawn(
    [
      BUBBLEWRAP,
      ...bubblewrapArgs(links, mounts, "/"),
      "--clearenv",
      "--",
      HARNESS,
      MERGE_ISOLATION_INSIDE,
      processNamespace,
      origin,
      ...paths,
    ],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const [status] = await Promise.all([
    probe.exited,
    new Response(probe.stderr).text(),
  ]);
  return status === 0;
}

/** Every address of the installed forges, as the way out is asked for it. */
const forgeAddresses = (record: InstallationRecord): string[] => [
  ...new Set(
    record.forges.flatMap(({ host, apiBase }) => {
      const api = new URL(apiBase);
      return [
        host.includes(":") ? host : `${host}:443`,
        `${api.hostname}:${api.port || "443"}`,
      ];
    }),
  ),
];

/** What the program inside says first: that the isolation holds, or what does not. */
export const VERDICT = /jig: isolation (?:verified|refused): .*/;

/** Why an isolated tool was never started, or undefined when its isolation was verified first. */
export function isolationRefusal(
  tool: ToolId,
  { stderr = "", stderrWatchHit: said }: Partial<AgentEnd>,
): Refusal | undefined {
  if (isolatedTool(tool) === undefined || said?.includes(VERIFIED))
    return undefined;
  const why = said ?? `it was not built: ${stderr.replace(/\s+/g, " ").trim()}`;
  return unavailable(`${tool} was not started, ${why}`.slice(0, 400));
}

/** What is started, and what the check inside is told to expect. */
function entered(
  prepared: IsolationInputs,
  snapshotPath: string,
  binding: CheckedOut,
  record: InstallationRecord,
  env: Environment,
  scratch: string,
  way: Way,
  pinned: readonly PinnedToolInstall[],
): Outcome<Isolation> {
  const { tool, workspace, testPostgres } = prepared;
  const { links, shown: tops } = systemTops();
  const shown = [
    ...tops,
    ...shownFor(
      prepared,
      snapshotPath,
      binding,
      record.harness.path,
      scratch,
      pinned,
    ),
  ];
  const sources = shown.flatMap(({ from }) => (from ? [from] : []));
  const exposed = exposedPrivate(env, sources);
  if (exposed)
    return unavailable(
      `${tool.id} was not started: a managed mount exposes ${exposed}`,
    );
  const path = isolatedPath(pinned.flatMap((one) => one.pathDirs));
  const expected: Expected = {
    tool: tool.id,
    places: [
      { at: "/", access: "read-only" },
      ...shown.map(({ at, access, from }) => ({
        ...{ at, access },
        ...(from === undefined ? {} : { shows: identityAt(from) }),
      })),
    ],
    links,
    privatePlaces: privatePlacesOf(env),
    namespaces: namespacesHere(),
    forges: forgeAddresses(record),
    ...(way.opencodeConfig === undefined
      ? {}
      : { opencodeConfig: way.opencodeConfig }),
    path,
  };
  return ok({
    env: isolatedEnv(env, tool.id, way.opencodeConfig, path),
    enter: (program, args, merge) => ({
      program: BUBBLEWRAP,
      args: [
        ...bubblewrapArgs(links, shown, workspace),
        ...["--", HARNESS, ISOLATED_COMMAND],
        JSON.stringify({ expected, program, args, merge, testPostgres }),
      ],
    }),
    refusal: () => way.refusal?.(),
    isSignedIn: () => way.isSignedIn?.() ?? true,
    refusedHosts: () => way.refusedHosts?.() ?? [],
    settingsFile: way.settingsFile,
    secrets: way.secrets,
    end: way.close,
  });
}

/** How many refused addresses of one run are kept: enough for a client, and a bound on an agent that tries many. */
const MOST_REFUSED = 20;

/** The open way from an isolated agent to its model. */
interface Way {
  close(): void;
  refusal?(): Refusal | undefined;
  isSignedIn?(): boolean;
  refusedHosts?(): readonly string[];
  readonly settingsFile?: string | undefined;
  readonly opencodeConfig?: string | undefined;
  readonly secrets?: readonly string[] | undefined;
}
type OpenWay = (socket: string) => Promise<Outcome<Way>>;

/** What a look at the Codex sign-in refuses an order with. */
function unusable(look: Exclude<CodexLook, { state: "ok" }>): Refusal {
  switch (look.state) {
    case "rate-limited":
      return limitReached(look.state, look.reason, look.resetsAtMs);
    case "credential-revoked":
      return refuse(look.state, look.reason);
    case "unknown":
      return unavailable(look.reason);
  }
}

/** Opens the OpenCode gateway after checking key file, base URL, extra hosts, and OpenCode Go limits. */
async function wayForOpencode(
  prepared: IsolationInputs,
  snapshotPath: string,
  from: Environment,
  model: string,
): Promise<Outcome<OpenWay>> {
  const provider = opencodeProviderOf(model);
  if (provider === undefined)
    return unavailable(`opencode cannot determine a provider for ${model}`);
  const peers = [
    prepared.workspace,
    prepared.outputDir,
    snapshotPath,
    prepared.tool.pluginRoot,
  ];
  const key = readOpencodeKey(from, peers);
  if (!key.ok) return key;
  const baseUrl = opencodeBaseUrlOf(from);
  if (!baseUrl.ok) return baseUrl;
  const extraHosts = opencodeExtraHostsOf(from);
  if (!extraHosts.ok) return extraHosts;
  if (isOpencodeGoBaseUrl(baseUrl.value)) {
    const look = await lookAtOpencodeUsage(
      baseUrl.value,
      key.value.path,
      key.value.key,
    );
    if (look.state === "rate-limited")
      return limitReached("rate-limited", look.reason, look.resetsAtMs);
    if (look.state === "credential-revoked")
      return refuse("credential-revoked", look.reason);
  }
  const allowed = opencodeAllowedHosts(baseUrl.value, extraHosts.value);
  const config = opencodeConfigContent(provider);
  return ok(async (socket) => {
    const gateway = await openOpencodeGateway(
      socket,
      baseUrl.value,
      key.value.key,
      allowed,
    );
    return gateway.ok
      ? ok({
          ...gateway.value,
          opencodeConfig: config,
          secrets: [key.value.key],
        })
      : gateway;
  });
}

/** How the tool's agent will reach its model, with a sign-in that lasts until the deadline, or why it cannot. */
async function wayFor(
  prepared: IsolationInputs,
  snapshotPath: string,
  from: Environment,
  deadlineAtMs: number,
  model: string,
  forges: readonly string[],
  onAnswer: ((answer: PassedAnswer) => void) | undefined,
): Promise<Outcome<OpenWay>> {
  const { tool } = prepared;
  if (tool.id === "codex") {
    const url = codexUrlOf(from);
    if (!url.ok) return url;
    const look = await lookAtCodex(tool.program, from, deadlineAtMs);
    return look.state === "ok"
      ? ok((socket) =>
          openCodexGateway(socket, url.value, look.access, undefined, onAnswer),
        )
      : unusable(look);
  }
  if (tool.id === "antigravity") {
    const hosts = antigravityHostsOf(from);
    if (!hosts.ok) return hosts;
    return ok(async (socket) => {
      const refused = new Set<string>();
      let isSignedIn = false;
      const note = (target: string): void => {
        // The check inside asks for these, to see them refused.
        if (
          HOST_PORT.test(target) &&
          !forges.includes(target) &&
          target !== UNRELATED &&
          refused.size < MOST_REFUSED
        )
          refused.add(target);
      };
      const close = await openGoogleGateway(socket, hosts.value, note, {
        onAnswer: () => (isSignedIn = true),
      });
      return close.ok
        ? ok({
            close: close.value,
            isSignedIn: () => isSignedIn,
            refusedHosts: () => [...refused],
          })
        : close;
    });
  }
  if (tool.id === "opencode")
    return wayForOpencode(prepared, snapshotPath, from, model);
  if (signInsOf(tool.id, from).length === 0)
    return unavailable(
      `${tool.id} has no sign-in: set one of ${isolatedTool(tool.id)?.signIn.join(", ")} in the harness's environment`,
    );
  const modelHost = modelHostOf(from);
  if (!modelHost.ok) return modelHost;
  return ok(async (socket) => {
    const close = await openHeldGateway(socket, [modelHost.value]);
    return close.ok ? ok({ close: close.value }) : close;
  });
}

/** What a tool finds of its own in the isolation: Antigravity's home/settings or OpenCode's policy dir. */
function ownFiles(
  { tool, workspace, outputDir }: IsolationInputs,
  snapshotPath: string,
  from: Environment,
  scratch: string,
  model: string,
): Outcome<string | undefined> {
  if (tool.id === "opencode") {
    const provider = opencodeProviderOf(model) ?? "opencode";
    const written = writeOpencodePolicyDir(
      join(scratch, "opencode-config"),
      provider,
    );
    return written.ok ? ok(undefined) : written;
  }
  if (tool.id !== "antigravity") return ok(undefined);
  const home = antigravityHome(
    join(scratch, "home"),
    from[ANTIGRAVITY_PROFILE_ENV] ?? "",
  );
  if (!home.ok) return home;
  return createAntigravitySettingsFile(
    join(scratch, "agy"),
    { workspace, outputDir, snapshotPath, pluginRoot: tool.pluginRoot },
    false,
  );
}

/**
 * Builds the isolation of one attempt in `scratch`, or says why this host
 * cannot. The directory must not exist yet; the attempt that named it removes
 * it, however this ends (attempts.ts).
 */
export async function isolate<Inputs extends IsolationInputs>(
  prepared: Inputs,
  snapshotPath: string,
  binding: CheckedOut,
  record: InstallationRecord,
  from: Environment,
  scratch: string,
  deadlineAtMs: number,
  model = "",
  onAnswer?: (answer: PassedAnswer) => void,
): Promise<Outcome<Isolation>> {
  const { tool, workspace } = prepared;
  const problem = bubblewrapProblem();
  if (problem !== undefined)
    return unavailable(`${tool.id} cannot be isolated: ${problem}`);
  const missing = helpersOf(tool).find((path) => !existsSync(path));
  if (missing !== undefined)
    return unavailable(`${tool.id} needs ${missing}, which is not there`);
  const repositoryTools = basePinnedTools(
    binding.commonDir,
    prepared.baseCommit ?? binding.commit,
  );
  if (!repositoryTools.ok)
    return unavailable(
      `the repository's pinned tools cannot be read: ${repositoryTools.reason}`,
    );
  const resolvedTools = resolvePinnedTools(repositoryTools.tools, from);
  if (resolvedTools.missing.length > 0)
    return unavailable(
      `the repository pins ${describePinnedTools(resolvedTools.missing)}, which ${
        resolvedTools.missing.length === 1 ? "is" : "are"
      } not installed on this host under mise`,
    );
  const open = await wayFor(
    prepared,
    snapshotPath,
    from,
    deadlineAtMs,
    model,
    forgeAddresses(record),
    onAnswer,
  );
  if (!open.ok) return open;
  let close: (() => void) | undefined;
  try {
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(join(scratch, "git"));
    const view = writeGitView(
      binding,
      workspace,
      join(scratch, "git"),
      OBJECTS,
    );
    const own = view.ok
      ? ownFiles(prepared, snapshotPath, from, scratch, model)
      : view;
    if (!own.ok) return own;
    const way = await open.value(join(scratch, "model.sock"));
    if (!way.ok) return way;
    close = way.value.close;
    const isolation = entered(
      prepared,
      snapshotPath,
      binding,
      record,
      from,
      scratch,
      { ...way.value, settingsFile: own.value },
      resolvedTools.provided,
    );
    if (!isolation.ok) close();
    return isolation;
  } catch (error) {
    close?.();
    return unavailable(`${tool.id} cannot be isolated (${errorName(error)})`);
  }
}
