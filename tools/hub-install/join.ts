// Scope: this machine joins its own Hub, for the one repository and with one
// slot. The join runs as the agents' account; its approval is the Hub's own
// command and goes only to the code and the two fingerprints that this join
// showed. `join.json` names them before the approval, so that the next run
// knows what a stopped one left at the Hub, and ends that before it joins again.
import { createPrivateKey, createPublicKey } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { keyFingerprint, wirePublicKey } from "@jig/protocol/host-proof";
import { isRecord } from "../../lib/record.ts";
import { SETPRIV } from "../../packages/harness/src/isolation-command.ts";
import { printable } from "../../packages/hub/src/program/finding.ts";
import { shellQuote } from "../../plugin/shared/cli.ts";
import { printedJson, timeOf, waitFor } from "./access.ts";
import { mustRun, ownedRegularFile, writeWhole } from "./commands.ts";
import { existingPorts, readJson } from "./config.ts";
import { secretFileProblem } from "./files.ts";
import { waitForHubReady } from "./hub.ts";
import type { HubInstallLayout, HubInstallPaths } from "./layout.ts";
import { hubCommand, hubOptions, type HubSourceRunner } from "./source.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

const AGAIN = "Run the same command again";
const FINGERPRINT = /^sha256:[0-9a-f]{64}$/;
/** Longer than any join lives. */
const JOIN_MS = 11 * 60_000;

export interface JoinOptions extends HubSourceRunner {
  readonly layout: HubInstallLayout;
  readonly agents: { readonly uid: number; readonly gid: number };
  /** Whether the person said that this machine joins. */
  readonly confirmed: boolean;
  /** The one repository, as owner/name. */
  readonly repository: string;
}

interface Keys {
  readonly userCode: string;
  readonly keyFingerprint: string;
  readonly encryptionKeyFingerprint: string;
}

interface JoinRecord extends Keys {
  readonly version: 1;
  /** `open` until the Hub and this machine agree that it has joined. */
  readonly state: "open" | "joined";
  readonly scope: ReturnType<typeof scopeFor>;
  /** What the approval answered, once it has. */
  readonly hostId?: string;
  /** The signing keys of joins that were stopped. A request on its way when
   * its run was killed can still enroll one of them. */
  readonly earlier: readonly string[];
}

interface Host {
  readonly hostId: string;
  readonly label: string;
  readonly keyFingerprint: string;
  readonly endsAtMs: number;
  readonly isActive: boolean;
  /** What it may do, in the words of this step. */
  readonly terms: object;
}

const scopeFor = (repository: string) => ({
  repositories: [repository.toLowerCase()],
  queues: ["default"],
});

/** Everything that this step asks for, as the Hub lists it. */
const termsFor = (repository: string) => ({
  role: "dispatcher",
  totalSlots: 1,
  scope: scopeFor(repository),
});

export const joinRecordPath = (layout: HubInstallLayout) =>
  join(layout.etcDir, "join.json");

function isJoinRecord(value: unknown): value is JoinRecord {
  return (
    isRecord(value) &&
    value.version === 1 &&
    ["open", "joined"].includes(String(value.state)) &&
    typeof value.userCode === "string" &&
    [value.keyFingerprint, value.encryptionKeyFingerprint].every((one) =>
      FINGERPRINT.test(String(one)),
    ) &&
    ["string", "undefined"].includes(typeof value.hostId) &&
    Array.isArray(value.earlier) &&
    value.earlier.every((one) => FINGERPRINT.test(String(one)))
  );
}

function readRecord({ layout }: JoinOptions): JoinRecord | undefined {
  const path = joinRecordPath(layout);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  const isOurs = ownedRegularFile(stat, process.getuid?.() ?? 0, 0o600);
  const record = isOurs ? readJson(path) : undefined;
  if (!isJoinRecord(record))
    throw new HubInstallError(
      `${path} is not as this step wrote it. Look at the Hub's hosts, revoke this machine there if it is listed, delete the file and run the same command again`,
    );
  return record;
}

const writeRecord = ({ layout }: JoinOptions, record: JoinRecord) =>
  writeWhole(joinRecordPath(layout), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });

/** One command of the Hub that reads or decides, and its answer. */
function askHub(
  options: JoinOptions,
  what: string,
  [command = "", ...args]: readonly string[],
): unknown {
  return printedJson(
    mustRun(
      options.runner,
      hubCommand(options, [command, options.paths.hubConfig, ...args]),
      what,
      hubOptions(options),
    ).stdout,
  );
}

function hostIn(value: unknown): Host {
  if (
    !isRecord(value) ||
    typeof value.hostId !== "string" ||
    typeof value.label !== "string" ||
    typeof value.keyFingerprint !== "string" ||
    typeof value.grantExpiresAtMs !== "number" ||
    !["active", "revoked"].includes(String(value.status))
  )
    throw new HubInstallError("The Hub's list of machines is not readable");
  const { hostId, label, role, totalSlots, scope } = value;
  return {
    hostId,
    label,
    keyFingerprint: value.keyFingerprint,
    endsAtMs: value.grantExpiresAtMs,
    isActive: value.status === "active",
    terms: { role, totalSlots, scope },
  };
}

function readHosts(options: JoinOptions): Host[] {
  const listed = askHub(options, "Listing the Hub's machines", ["hosts"]);
  if (!Array.isArray(listed))
    throw new HubInstallError("The Hub did not list its machines");
  return listed.map(hostIn);
}

const asHub = (options: JoinOptions, ...args: readonly string[]) =>
  `cd / && sudo -u jig-hub -H ${[...hubCommand(options, args)].map(shellQuote).join(" ")}`;

/** This kind of installation is for one machine (ADR-0038). */
function refuseOthers(options: JoinOptions, others: readonly Host[]): void {
  const [other] = others;
  if (other === undefined) return;
  const names = others.map(
    ({ label, hostId }) => `${printable(label)} (${printable(hostId)})`,
  );
  throw new HubInstallError(
    `Another machine is active at this Hub: ${names.join(", ")}. This installation is for one machine, so this step stops here and leaves the other one alone. If that one is not needed any more, end it and run the same command again:
  ${asHub(options, "revoke", options.paths.hubConfig, "host", printable(other.hostId))}`,
  );
}

function revoke(options: JoinOptions, hostId: string): void {
  const { paths, runner } = options;
  const ran = runner(
    hubCommand(options, ["revoke", paths.hubConfig, "host", hostId]),
    hubOptions(options),
  );
  // Nothing enrolled and no approval left is what this is for.
  if (ran.exitCode !== 0 && !ran.stderr.startsWith("not-found:"))
    throw new HubInstallError(
      `The Hub did not end the join that an earlier run left: ${ran.stderr.trim() || "no answer"}. ${AGAIN}`,
    );
}

/** End what a stopped run left at the Hub. Its key died with it. */
function endEarlier(options: JoinOptions, record: JoinRecord | undefined) {
  const ours = record ? [record.keyFingerprint, ...record.earlier] : [];
  const hosts = readHosts(options);
  const isOurs = (host: Host) => ours.includes(host.keyFingerprint);
  const active = hosts.filter(({ isActive }) => isActive);
  refuseOthers(
    options,
    active.filter((host) => !isOurs(host)),
  );
  for (const { hostId } of active.filter(isOurs)) revoke(options, hostId);
  // An approval that no machine has used is in no list.
  const approved = record?.hostId;
  if (approved && !hosts.some(({ hostId }) => hostId === approved))
    revoke(options, approved);
}

/** Wait until the Hub admits machines: a new one does after six minutes. */
async function waitForAdmission({ paths }: JoinOptions): Promise<void> {
  for (;;) {
    await waitForHubReady(paths.feedSocket);
    const answer = await fetch("http://localhost/ready", {
      unix: paths.feedSocket,
      signal: AbortSignal.timeout(5_000),
    });
    const end = /^quarantine-active until (.+)$/m.exec(await answer.text());
    if (end?.[1] === undefined) return;
    if (!/^\d{4}-\S+Z$/.test(end[1]))
      throw new HubInstallError(`The Hub admits no machine until ${end[1]}`);
    await waitFor(Temporal.Instant.from(end[1]).epochMilliseconds);
  }
}

/** Where the Hub listens for machines, and the key that it must prove. */
function hubPin({ paths, hub }: JoinOptions) {
  const document = readJson(paths.hubConfig);
  const port = existingPorts(document)?.host;
  const instance = isRecord(document) ? document.instanceId : undefined;
  if (port === undefined || typeof instance !== "string")
    throw new HubInstallError(
      `${paths.hubConfig} does not say where the Hub is`,
    );
  const problem = secretFileProblem(paths.signingKey, hub, () => true);
  if (problem !== undefined) throw new HubInstallError(problem);
  const key = createPrivateKey(readFileSync(paths.signingKey));
  return {
    url: `http://127.0.0.1:${port}`,
    instance,
    fingerprint: keyFingerprint(wirePublicKey(createPublicKey(key))),
  };
}

const dispatcherCommand = (options: JoinOptions, args: readonly string[]) => [
  options.bun,
  "--no-env-file",
  "--no-install",
  `${options.installed}/dispatcher/main.js`,
  ...args,
  "--state",
  options.paths.dispatcherDir,
];

const agentOptions = ({ installed, agents, layout }: JoinOptions) => ({
  cwd: `${installed}/dispatcher`,
  uid: agents.uid,
  gid: agents.gid,
  env: {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: layout.agentsHome,
  },
});

/** Start the join. The system kills it when this process dies, and it holds
 * the lock `held` until it has ended, so no other run begins beside it. The
 * locked file is also where it reads its scope, which leaves no other file. */
function startJoin(options: JoinOptions, held: number) {
  const pin = hubPin(options);
  const lock = joinLockPath(options);
  writeFileSync(lock, JSON.stringify(scopeFor(options.repository)));
  chmodSync(lock, 0o644);
  return Bun.spawn(
    [
      SETPRIV,
      "--pdeathsig",
      "KILL",
      "--",
      ...dispatcherCommand(options, [
        "join",
        ...["--hub", pin.url, "--instance", pin.instance],
        ...["--fingerprint", pin.fingerprint, "--scope", "/dev/stdin"],
        ...["--role", "dispatcher", "--kind", "personal", "--slots", "1"],
      ]),
    ],
    {
      ...agentOptions(options),
      stdin: held,
      stdout: "pipe",
      stderr: "pipe",
      timeout: JOIN_MS,
      killSignal: "SIGKILL",
    },
  );
}

/** The lines of the join's output, as they come. */
async function* linesOf(output: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of output) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
}

function noticeIn(line: string): Keys {
  const value = printedJson(line);
  if (
    !isRecord(value) ||
    !/^[A-Z0-9]{8}$/.test(String(value.userCode)) ||
    !FINGERPRINT.test(String(value.keyFingerprint)) ||
    !FINGERPRINT.test(String(value.encryptionKeyFingerprint))
  )
    throw new HubInstallError("The join showed no code and fingerprints");
  return {
    userCode: String(value.userCode),
    keyFingerprint: String(value.keyFingerprint),
    encryptionKeyFingerprint: String(value.encryptionKeyFingerprint),
  };
}

/** Stop unless the Hub holds exactly this join under this code. */
function checkPending(options: JoinOptions, keys: Keys): void {
  const listed = askHub(options, "Listing the open joins", ["joins"]);
  const found = [listed]
    .flat()
    .filter((one) => isRecord(one) && one.userCode === keys.userCode);
  const { scope, ...terms } = termsFor(options.repository);
  const own = {
    ...keys,
    ...terms,
    hostKind: "personal",
    requestedScope: scope,
    status: "pending",
  };
  const [one] = found;
  const shown = Object.fromEntries(
    Object.keys(own).map((name) => [name, isRecord(one) && one[name]]),
  );
  if (found.length !== 1 || !isDeepStrictEqual(shown, own))
    throw new HubInstallError(
      `What the Hub holds under the code ${keys.userCode} is not the join of this machine. Nothing was approved. ${AGAIN}`,
    );
}

/** Approve this one join, and give the ID of the machine that it makes. */
function approve(options: JoinOptions, keys: Keys): string {
  const answer = askHub(options, "Approving the join of this machine", [
    "approve",
    keys.userCode,
    "--key-fingerprint",
    keys.keyFingerprint,
    "--encryption-key-fingerprint",
    keys.encryptionKeyFingerprint,
  ]);
  if (
    !isRecord(answer) ||
    answer.status !== "approved" ||
    typeof answer.hostId !== "string"
  )
    throw new HubInstallError(`The Hub did not say what it approved. ${AGAIN}`);
  return answer.hostId;
}

/** What a join that failed means for the person who installs. */
function joinProblem(stderr: string): HubInstallError {
  const said = printable(stderr.trim()) || "no reason was given";
  return new HubInstallError(
    /^join-uncertain:/.test(said)
      ? `The Hub may have recorded this machine, and the join did not end well here. ${AGAIN}: it settles that first`
      : `This machine did not join: ${said}`,
  );
}

async function joinOnce(
  options: JoinOptions,
  held: number,
  before: JoinRecord | undefined,
): Promise<void> {
  const child = startJoin(options, held);
  const errors = child.stderr.text();
  try {
    const lines = linesOf(child.stdout);
    const shown = await lines.next();
    if (shown.done) throw joinProblem(await errors);
    const keys = noticeIn(shown.value);
    console.log(`This machine asks to join with the code ${keys.userCode}
      signing key     ${keys.keyFingerprint}
      encryption key  ${keys.encryptionKeyFingerprint}`);
    checkPending(options, keys);
    const record: JoinRecord = {
      version: 1,
      state: "open",
      scope: scopeFor(options.repository),
      ...keys,
      earlier: before ? [before.keyFingerprint, ...before.earlier] : [],
    };
    writeRecord(options, record);
    // Another machine may have joined while this one asked. One of `earlier`
    // is ended at the end.
    refuseOthers(
      options,
      readHosts(options).filter(
        (host) =>
          host.isActive && !record.earlier.includes(host.keyFingerprint),
      ),
    );
    const hostId = approve(options, keys);
    writeRecord(options, { ...record, hostId });
    if ((await child.exited) !== 0) throw joinProblem(await errors);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

/** Check with the Hub that this machine is its one machine, and close the
 * record. Gives undefined when the Hub takes its key no more. */
function confirmJoined(options: JoinOptions, instance: string) {
  const { runner, layout } = options;
  const ran = runner(
    dispatcherCommand(options, ["status", "--instance", instance]),
    { ...agentOptions(options), timeoutMs: 60_000 },
  );
  if (ran.stderr.startsWith("credential-revoked:")) return undefined;
  const status = ran.exitCode === 0 ? printedJson(ran.stdout) : undefined;
  if (!isRecord(status))
    throw new HubInstallError(
      `This machine has a saved key, and the Hub does not confirm it: ${printable(ran.stderr.trim()) || "no answer"}. ${AGAIN}. If it stays so, see "If the Hub does not confirm the key" in tools/hub-install/README.md`,
    );
  const active = readHosts(options).filter(({ isActive }) => isActive);
  const own = active.find(({ hostId }) => hostId === status.hostId);
  if (own === undefined)
    throw new HubInstallError(
      `The Hub does not list this machine as active. ${AGAIN}`,
    );
  const record = readRecord(options);
  // A request that was on its way when its run was killed.
  const late = active.filter(
    (host) => host !== own && record?.earlier.includes(host.keyFingerprint),
  );
  refuseOthers(
    options,
    active.filter((host) => host !== own && !late.includes(host)),
  );
  for (const { hostId } of late) revoke(options, hostId);
  if (record?.state !== "open") return own;
  if (record.keyFingerprint !== own.keyFingerprint)
    throw new HubInstallError(
      `This machine is ${printable(own.hostId)} at the Hub, by another key than this step approved. If somebody joined it by hand, delete ${joinRecordPath(layout)} and run the same command again`,
    );
  writeRecord(options, { ...record, state: "joined", hostId: own.hostId });
  return own;
}

function sayJoined(options: JoinOptions, instance: string): void {
  const { repository } = options;
  const own = confirmJoined(options, instance);
  if (own === undefined) {
    // The Hub refuses a key whose time is over as it does a revoked one.
    const known = readRecord(options)?.hostId;
    const ended = readHosts(options).find(
      ({ hostId, isActive, endsAtMs }) =>
        hostId === known &&
        isActive &&
        endsAtMs <= Temporal.Now.instant().epochMilliseconds,
    );
    console.log(
      `  --  ${
        ended
          ? `the time of this machine at the Hub ended on ${timeOf(ended.endsAtMs)}. This run does not renew it.`
          : "this machine had joined, and someone ended that at the Hub. This run leaves it so."
      }
      To let it join again, run this and then the same command:
      cd / && sudo -u jig-agents -H ${dispatcherCommand(options, ["leave", "--instance", instance]).map(shellQuote).join(" ")}`,
    );
    return;
  }
  const isAsked = isDeepStrictEqual(own.terms, termsFor(repository));
  console.log(
    `  ok  this machine has joined${isAsked ? ` for ${repository}` : ""} as ${printable(own.label)} (${own.hostId}), until ${timeOf(own.endsAtMs)}`,
  );
  if (!isAsked)
    console.log(
      `      This is not what this step asks for, and it stays as it is: ${printable(JSON.stringify(own.terms))}`,
    );
  console.log("      This run started no agent and no service for it.");
}

function instanceOf({ hubConfig }: HubInstallPaths): string {
  const document = readJson(hubConfig);
  return isRecord(document) ? String(document.instanceId) : "";
}

/** The key that this machine saves when it joins the Hub `instance`. */
const enrollmentPath = (paths: HubInstallPaths, instance: string) =>
  join(paths.dispatcherDir, `${instance}.json`);

/** Whether this machine has a key for its Hub, also one that the Hub takes no
 * more. It then joins no second time, whatever the person answers. */
export const hasEnrollment = (paths: HubInstallPaths): boolean =>
  existsSync(enrollmentPath(paths, instanceOf(paths)));

const joinLockPath = ({ layout }: JoinOptions) =>
  join(dirname(layout.lockFile), "join.lock");

/** Let this machine join once, or say that it has. Without a yes it only
 * looks. */
export async function settleJoin(options: JoinOptions): Promise<void> {
  await lockedFile(
    joinLockPath(options),
    async (held) => {
      const instance = instanceOf(options.paths);
      if (!hasEnrollment(options.paths)) {
        if (!options.confirmed) return;
        const record = readRecord(options);
        endEarlier(options, record);
        await waitForAdmission(options);
        await joinOnce(options, held, record);
      }
      sayJoined(options, instance);
    },
    `The join of an earlier run is still ending. Wait a moment. ${AGAIN}`,
  );
}
