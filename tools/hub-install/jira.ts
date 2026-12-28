// Scope: the operator's flow for reading Jira on an installed single-machine
// hub: put the sign-in's folder, its settings, its renewal and the Hub's Jira
// source in place, take all of it away again, and give the sign-in to another
// account. The Hub's own program talks to Atlassian and decides whom it takes.
// Every step can be run again after a stop, and the Hub hears of Jira last.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { syncDirectory } from "../../packages/hub/src/program/credential-files.ts";
import { JIRA_CALLBACK_PATH } from "../../packages/hub/src/server/jira-callback-path.ts";
import {
  assertFixed,
  SIGN_INS,
} from "../../packages/hub/src/program/jira-folder.ts";
import {
  CLIENT_SECRET,
  folderOf,
  jiraConfig,
  type JiraSignInConfig,
  NEW_CLIENT_SECRET,
  readSignIn,
  recordedStatus,
  signInFile,
  tokenFile,
} from "../../packages/hub/src/program/jira-sign-in.ts";
import { breakerRegistry } from "../../packages/hub/src/program/source-breakers.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import {
  mustRun,
  removeStagingFilesIn,
  runCommand,
  type Runner,
  writeWhole,
} from "./commands.ts";
import { readSecret } from "./company-sign-in.ts";
import { readJson, writeConfigFile } from "./config.ts";
import {
  inWords,
  RENEWAL,
  RENEWAL_TIMER,
  signInHere,
} from "./jira-installed.ts";
import {
  type HubInstallLayout,
  INSTALL_MARKER_TEXT,
  layoutWith,
  pathsOf,
} from "./layout.ts";
import { execStart, UNIT_MARKER, writeOwnedFile } from "./services.ts";
import {
  changeHubBinding,
  hubCommand,
  listHubBindings,
  replaceHubConfig,
} from "./source.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

const COMMAND = "sudo bun --no-env-file tools/hub-install/jira.ts";
const USAGE = `usage: ${COMMAND} on [--jira-file <file>] [--person <your name at the front>]
       ${COMMAND} change-account --jira-file <file> --from <account ID> [--person <your name at the front>]
       ${COMMAND} off`;
const RENEWAL_SERVICE = `${RENEWAL}.service`;
const DEFAULT_WAIT_MS = 30_000;

type Document = Readonly<Record<string, unknown>>;

export interface JiraOptions {
  readonly layout?: Partial<HubInstallLayout>;
  readonly runner?: Runner;
  /** Runs a command that asks the operator, on their own terminal. */
  readonly converse?: (command: readonly string[]) => Promise<number | null>;
}

type Installed = ReturnType<typeof installedHub>;

interface Settings {
  readonly signIn: JiraSignInConfig;
  readonly source: Document;
  readonly secret?: string;
}

const onTerminal = async (command: readonly string[]) =>
  await Bun.spawn([...command], {
    cwd: "/",
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  }).exited;

/** The copy that the install marker names, which only root can write. */
function installedCopy({ marker, installRoot }: HubInstallLayout): string {
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  const text =
    stat?.isFile() &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o022) === 0
      ? readFileSync(marker, "utf8")
      : "";
  const copy = text.slice(INSTALL_MARKER_TEXT.length).trim();
  if (
    !text.startsWith(INSTALL_MARKER_TEXT) ||
    dirname(copy) !== installRoot ||
    !existsSync(join(copy, "hub", "main.js"))
  )
    throw new HubInstallError(`${marker} names no installed hub`);
  return copy;
}

function installedHub(options: JiraOptions) {
  const layout = layoutWith(options.layout);
  const { uid, gid } = statSync(layout.hubHome);
  return {
    installed: installedCopy(layout),
    bun: process.execPath,
    layout,
    paths: pathsOf(layout),
    hub: { uid, gid },
    runner: options.runner ?? runCommand,
    converse: options.converse ?? onTerminal,
    lockFile: layout.lockFile,
    signInConfig: join(layout.etcDir, "jira-read.json"),
    /** The next account's, until its consent is kept. */
    nextConfig: join(layout.etcDir, "jira-read.next.json"),
    service: join(layout.systemdDir, RENEWAL_SERVICE),
    timer: join(layout.systemdDir, RENEWAL_TIMER),
  };
}

function hubDocument({ paths }: Installed): Document {
  const document = readJson(paths.hubConfig);
  if (!isRecord(document) || !isRecord(document.sources))
    throw new HubInstallError(
      `${paths.hubConfig} has no sources yet: set up a GitHub repository first`,
    );
  return document;
}

const sourcesOf = (document: Document) =>
  isRecord(document.sources) ? document.sources : {};

/** What a person wrote, checked by the programs that will read it. */
function readJiraFile(hub: Installed, file: string): Settings {
  const written = isAbsolute(file) ? readJson(file) : undefined;
  if (!isRecord(written))
    throw new HubInstallError(`${file} must be the full path of a JSON object`);
  const { clientId, clientSecretFile, ...rest } = written;
  if (typeof clientSecretFile !== "string" || Object.hasOwn(rest, "tokenFile"))
    throw new HubInstallError(
      `${file} must name a clientSecretFile, and no tokenFile`,
    );
  const document = hubDocument(hub);
  try {
    const projects = Object.values(Object(rest.projects) as Document);
    const signIn = jiraConfig({
      app: "read",
      cloudId: rest.cloudId,
      clientId,
      callback: `${document.dashboardOrigin}${JIRA_CALLBACK_PATH}`,
      projects: projects.map((project) => Object(project).key),
      reader: hub.hub.uid,
      hub: hub.paths.hubConfig,
    });
    const source = { ...rest, tokenFile: tokenFile(signIn) };
    breakerRegistry(readSources({ ...sourcesOf(document), jira: source }));
    return { signIn, source, secret: readSecret(clientSecretFile) };
  } catch (error) {
    throw new HubInstallError(`${file}: ${inWords(error)}`);
  }
}

/** The settings of an earlier run, whose secret is in its place already. */
function settingsHere(hub: Installed): Settings {
  const signIn = signInHere(hub.signInConfig);
  const { jira } = sourcesOf(hubDocument(hub));
  if (!signIn || !isRecord(jira))
    throw new HubInstallError("Jira is not set up here yet: name --jira-file");
  return { signIn, source: jira };
}

/** Other settings than those that stand here are never put over them. */
function requireSame(hub: Installed, { signIn, source }: Settings): void {
  const here = signInHere(hub.signInConfig);
  const { jira } = sourcesOf(hubDocument(hub));
  if (
    (here && !isDeepStrictEqual(here, signIn)) ||
    (jira !== undefined && !isDeepStrictEqual(jira, source))
  )
    throw new HubInstallError(
      "Jira is set up here with other settings. Use change-account for another account, or off first",
    );
}

const asRoot = (mode: number) => {
  const uid = process.getuid?.() ?? 0;
  return { mode, uid, gid: uid === 0 ? 0 : (process.getgid?.() ?? 0) };
};

function prepareFolder(signIn: JiraSignInConfig): void {
  const folder = folderOf(signIn);
  mkdirSync(folder, { recursive: true, mode: 0o711 });
  assertFixed(folder);
  chmodSync(SIGN_INS, 0o755);
  chmodSync(folder, 0o711);
}

function writeRenewal(hub: Installed): void {
  const { uid } = asRoot(0);
  const program = join(hub.installed, "hub", "main.js");
  const start = execStart(hub, program, ["renew-tokens", hub.signInConfig]);
  writeOwnedFile(
    hub.service,
    `${UNIT_MARKER}[Unit]
Description=Keep the Jira sign-in of the Hub
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=${start}
TimeoutStartSec=3min
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ReadWritePaths=${SIGN_INS}
`,
    uid,
  );
  writeOwnedFile(
    hub.timer,
    `${UNIT_MARKER}[Unit]
Description=Look after the Jira sign-in of the Hub every minute

[Timer]
OnCalendar=minutely
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
`,
    uid,
  );
}

const systemctl = (hub: Installed, ...args: readonly string[]) =>
  mustRun(hub.runner, ["systemctl", ...args], `systemctl ${args.join(" ")}`);

const atHub = (hub: Installed, person?: string) =>
  person ? ["--hub", hub.paths.hubConfig, "--person", person] : [];

/** Whether the sign-in that is here still works, once its renewal has looked. */
function standsAlready(hub: Installed, signIn: JiraSignInConfig): boolean {
  if (!existsSync(signInFile(signIn))) return false;
  const ran = hub.runner(hubCommand(hub, ["renew-tokens", hub.signInConfig]));
  const { state, reason } = recordedStatus(signIn) ?? {};
  // A run that had no turn leaves the status of an earlier one.
  if (state === "signed-in" && ran.exitCode === 0) return true;
  if (state === "ended" || state === "refused") return false;
  throw new HubInstallError(
    `The sign-in cannot be renewed now (${reason ?? "its command failed"}). Run this again later`,
  );
}

const secretIn = (signIn: JiraSignInConfig, name: string) => {
  const file = join(folderOf(signIn), name);
  return existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
};

/** Put the app's secret in place. One that differs from the secret of a sign-in
 * that stands waits beside it until Atlassian has taken it: true then. */
function placeSecret({ signIn, secret }: Settings): boolean {
  const waiting = join(folderOf(signIn), NEW_CLIENT_SECRET);
  if (secret === undefined) {
    if (existsSync(waiting))
      throw new HubInstallError(
        "A change of the app's secret was cut short. Run on again with --jira-file",
      );
    return false;
  }
  const isNew =
    existsSync(signInFile(signIn)) &&
    secretIn(signIn, CLIENT_SECRET) !== secret.trim();
  if (!isNew) rmSync(waiting, { force: true });
  writeWhole(
    isNew ? waiting : join(folderOf(signIn), CLIENT_SECRET),
    secret,
    asRoot(0o600),
  );
  return isNew;
}

async function signInOnce(
  hub: Installed,
  { signIn, source }: Settings,
  person: string | undefined,
  hasNewSecret: boolean,
): Promise<void> {
  if (hasNewSecret || !standsAlready(hub, signIn)) {
    const consent = [
      "consent-jira",
      hub.signInConfig,
      ...(hasNewSecret ? ["--new-secret"] : []),
      ...atHub(hub, person),
    ];
    if ((await hub.converse(hubCommand(hub, consent))) !== 0) {
      const waiting = join(folderOf(signIn), NEW_CLIENT_SECRET);
      const isRefused = existsSync(waiting);
      rmSync(waiting, { force: true });
      throw new HubInstallError(
        `No account was taken, for the reason above. ${isRefused ? "The app's secret stays the one before. " : ""}Run this again`,
      );
    }
  }
  const site = recordedStatus(signIn)?.site;
  if (site !== source.site)
    throw new HubInstallError(
      `The sign-in is for ${site}, and the settings name ${source.site}. Correct site in the settings`,
    );
}

const bindingOf = (hub: Installed, projectId: string) =>
  listHubBindings(hub).find(({ source }) => source === projectId)?.state;

function bindProjects(hub: Installed, source: Document): void {
  for (const projectId of Object.keys(Object(source.projects) as Document)) {
    if (bindingOf(hub, projectId) !== "served")
      changeHubBinding(hub, "bind", projectId);
    const state = bindingOf(hub, projectId);
    if (state !== "served")
      throw new HubInstallError(
        `The hub does not serve the Jira project ${projectId}: ${state}`,
      );
  }
}

/** Set Jira up, or go on where an earlier run stopped. */
export async function turnOn(
  options: JiraOptions,
  file?: string,
  person?: string,
): Promise<void> {
  const hub = installedHub(options);
  await lockedFile(hub.lockFile, async () => {
    if (existsSync(hub.nextConfig))
      throw new HubInstallError(
        "A change of the account was cut short. Run change-account again, or off",
      );
    const settings =
      file === undefined ? settingsHere(hub) : readJiraFile(hub, file);
    requireSame(hub, settings);
    const { signIn, source } = settings;
    // Before the secret: `off` finds the folder by these settings alone.
    writeConfigFile(hub.signInConfig, { jira: signIn });
    prepareFolder(signIn);
    const hasNewSecret = placeSecret(settings);
    writeRenewal(hub);
    systemctl(hub, "daemon-reload");
    await signInOnce(hub, settings, person, hasNewSecret);
    systemctl(hub, "enable", "--now", RENEWAL_TIMER);
    const document = hubDocument(hub);
    const sources = { ...sourcesOf(document), jira: source };
    await replaceHubConfig(hub, { ...document, sources }, DEFAULT_WAIT_MS);
    bindProjects(hub, source);
  });
}

/** The sources without Jira. An older Hub does not start with its breakers. */
function withoutJira(document: Document): Document {
  const { jira: _jira, breakers, ...sources } = sourcesOf(document);
  const kept = (Array.isArray(breakers) ? breakers : []).filter(
    ({ key }) => !/^jira-(?:reads|sign-in)(?:\.|$)/.test(key),
  );
  return {
    ...document,
    sources: { ...sources, ...(kept.length ? { breakers: kept } : {}) },
  };
}

function removeRenewal(hub: Installed): void {
  const units = [hub.timer, hub.service].filter((unit) => existsSync(unit));
  for (const unit of units)
    if (!readFileSync(unit, "utf8").startsWith(UNIT_MARKER))
      throw new HubInstallError(`${unit} belongs to another installation`);
  if (units.includes(hub.timer))
    systemctl(hub, "disable", "--now", RENEWAL_TIMER);
  if (units.includes(hub.service)) systemctl(hub, "stop", RENEWAL_SERVICE);
  for (const unit of units) rmSync(unit);
  systemctl(hub, "daemon-reload");
}

/** Every file of the sign-in, and the parent once no sign-in is left. */
function removeFolder(signIn: JiraSignInConfig): void {
  const folder = folderOf(signIn);
  if (!existsSync(SIGN_INS)) return;
  if (existsSync(folder)) assertFixed(folder);
  rmSync(folder, { recursive: true, force: true });
  syncDirectory(SIGN_INS);
  try {
    rmdirSync(SIGN_INS);
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOTEMPTY") throw error;
  }
}

/** What `on` did not make and no settings name: told, and never touched. */
function othersHere(hub: Installed): string[] {
  const names = existsSync(SIGN_INS) ? readdirSync(SIGN_INS) : [];
  const folders = names
    .filter((name) => name.endsWith("-read"))
    .map(
      (name) =>
        `${join(SIGN_INS, name)} is still here with all that is in it, and no settings name it. Look at it, and remove it by hand`,
    );
  const timer = hub.runner(["systemctl", "is-active", RENEWAL_TIMER]);
  return timer.exitCode === 0
    ? [
        ...folders,
        `${RENEWAL_TIMER} still runs, and this installer did not make it. End it with systemctl disable --now ${RENEWAL_TIMER}`,
      ]
    : folders;
}

/** End the binding, whatever state the Hub lists it in: it keeps one as well
 * while it does not serve it. Gives the reason when the binding may be left. */
function unbind(hub: Installed, projectId: string): string | undefined {
  try {
    changeHubBinding(hub, "remove", projectId);
  } catch (error) {
    const reason = inWords(error);
    // The one refusal that says that there is nothing to end.
    if (!/: not-bound: /.test(reason))
      return `the binding of the Jira project ${projectId} may still be there: ${reason}`;
  }
  return undefined;
}

/** End the bindings, and have the Hub run without Jira. */
async function leaveHub(hub: Installed): Promise<void> {
  const document = readJson(hub.paths.hubConfig);
  if (!isRecord(document) || !isRecord(document.sources)) return;
  const { jira } = document.sources;
  if (isRecord(jira)) {
    // After a stop of `on` the running Hub may not know the projects yet.
    await replaceHubConfig(hub, document, DEFAULT_WAIT_MS);
    const left = Object.keys(Object(jira.projects) as Document).flatMap(
      (projectId) => unbind(hub, projectId) ?? [],
    );
    if (left.length) throw new HubInstallError(left.join("; "));
  }
  await replaceHubConfig(hub, withoutJira(document), DEFAULT_WAIT_MS);
}

/** Take away all that `on` put here, the secrets first. The settings of the
 * sign-in go last, so that a run that was stopped finds the rest by them. */
export async function turnOff(options: JiraOptions): Promise<void> {
  const hub = installedHub(options);
  await lockedFile(hub.lockFile, async () => {
    removeRenewal(hub);
    const signIn = signInHere(hub.signInConfig);
    if (signIn) removeFolder(signIn);
    const left = othersHere(hub);
    try {
      await leaveHub(hub);
      for (const file of [hub.nextConfig, hub.signInConfig])
        rmSync(file, { force: true });
      // What a stop left of a file that was being written.
      removeStagingFilesIn([hub.layout.etcDir, hub.layout.systemdDir]);
    } catch (error) {
      left.unshift(
        `The installer's renewal and the secrets that ${hub.signInConfig} names are gone, but the Hub has not let go of Jira: ${inWords(error)}. Settle what this names, start the Hub if it is down, then run off again`,
      );
    }
    if (left.length) throw new HubInstallError(left.join("\n"));
  });
}

/** Whether the new account's sign-in was kept, although its command failed. */
function isKept(signIn: JiraSignInConfig, from: string): boolean {
  const held = readSignIn(signIn, { anyClient: true });
  return (
    held?.clientId === signIn.clientId && held.earlierAccounts?.at(-1) === from
  );
}

/** Refuse settings that differ in more than the app, and any change but the one
 * that was begun: its secret is here. */
function requireThisChange(
  hub: Installed,
  { signIn, source }: Settings,
  file: string,
  from: string,
): void {
  const here = settingsHere(hub);
  const other = { ...signIn, clientId: here.signIn.clientId };
  if (
    !isDeepStrictEqual(here.signIn, other) ||
    !isDeepStrictEqual(here.source, source)
  )
    throw new HubInstallError(
      `${file} may differ from what is set up here in the clientId and its secret alone`,
    );
  assertFixed(folderOf(signIn));
  const held = readSignIn(signIn, { anyClient: true });
  const before = held?.earlierAccounts?.at(-1);
  if (
    before !== undefined &&
    held?.clientId !== here.signIn.clientId &&
    !isKept(signIn, from)
  )
    throw new HubInstallError(
      `The change from ${before} to the app ${held?.clientId} is not finished, and no renewal comes through before it is. Run it again with that app's settings and --from ${before}`,
    );
}

/** Ask for the new account's consent, or finish with the one that is kept. The
 * secret that a kept sign-in came with stays, whatever the settings name. */
async function takeAccount(
  hub: Installed,
  { signIn, secret = "" }: Settings,
  from: string,
  person: string | undefined,
): Promise<void> {
  const newSecret = join(folderOf(signIn), NEW_CLIENT_SECRET);
  if (!isKept(signIn, from)) writeWhole(newSecret, secret, asRoot(0o600));
  else if (!existsSync(newSecret)) return;
  const change = ["change-jira-account", hub.nextConfig, "--from", from];
  const code = await hub.converse(
    hubCommand(hub, [...change, ...atHub(hub, person)]),
  );
  if (code === 0) return;
  if (isKept(signIn, from))
    throw new HubInstallError(
      "The new account is taken, and the change is not finished. Run this again",
    );
  for (const left of [newSecret, hub.nextConfig]) rmSync(left, { force: true });
  throw new HubInstallError(
    "The account was not changed, for the reason above. The Hub goes on as before",
  );
}

/** Give the sign-in to another account. The Hub goes on reading as the old one
 * until the new one's sign-in is kept, and after a change that was refused. */
export async function changeAccount(
  options: JiraOptions,
  file: string,
  from: string,
  person?: string,
): Promise<void> {
  const hub = installedHub(options);
  await lockedFile(hub.lockFile, async () => {
    const settings = readJiraFile(hub, file);
    const { signIn, secret } = settings;
    requireThisChange(hub, settings, file, from);
    writeConfigFile(hub.nextConfig, { jira: signIn });
    await takeAccount(hub, settings, from, person);
    renameSync(hub.nextConfig, hub.signInConfig);
    syncDirectory(dirname(hub.signInConfig));
    // A stop may have kept the new sign-in and left the old account's token.
    if (!standsAlready(hub, signIn))
      throw new HubInstallError(
        `The new account is taken, and its sign-in does not renew: ${String(recordedStatus(signIn)?.reason)}. doctor.ts says what to do`,
      );
    if (secretIn(signIn, CLIENT_SECRET) !== secret?.trim())
      throw new HubInstallError(
        `The new account was taken already, with another secret than the one that ${file} names, and that one stays. To change the app's secret, run on with --jira-file`,
      );
  });
}

const OLD_CONSENT =
  "signed in to Atlassian as that account, remove the app under Connected apps, which ends its tokens";

async function main(): Promise<number> {
  const { values, positionals } = strictOptions(
    {
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        "jira-file": { type: "string" },
        from: { type: "string" },
        person: { type: "string" },
      },
    },
    USAGE,
  );
  const { "jira-file": file, from, person } = values;
  const [command, ...extra] = positionals;
  if (extra.length) throw new HubInstallError(USAGE);
  if (process.getuid?.() !== 0)
    throw new HubInstallError("This command must run as root through sudo");
  if (command === "on" && !from) {
    await turnOn({}, file, person);
    console.log("The Hub reads Jira. doctor.ts says how the sign-in stands.");
  } else if (command === "change-account" && file && from) {
    await changeAccount({}, file, from, person);
    console.log(
      `The Hub reads Jira as the new account. Take the old one's role in the projects away and, ${OLD_CONSENT}.`,
    );
  } else if (command === "off" && !file && !from && !person) {
    await turnOff({});
    console.log(
      `Nothing that on made is left here. Delete your own file with the app's secret too. Last, for the account that the Hub had: ${OLD_CONSENT}.`,
    );
  } else throw new HubInstallError(USAGE);
  return 0;
}

if (import.meta.main) cli(main);
