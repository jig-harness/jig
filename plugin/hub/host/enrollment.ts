/** The host side of the device grant. The approver independently checks the hub's fingerprint. */
import { Buffer } from "node:buffer";
import {
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { isDeepStrictEqual } from "node:util";
import {
  keepOwnerMode,
  ownerModeKnown,
} from "../../dispatch/lib/hub-owner-mode.ts";
import {
  type MachineConfig,
  machineConfigPath,
  parseMachineConfigText,
} from "../../dispatch/lib/machine-config.ts";
import { stateRoot } from "../../dispatch/receipts.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode } from "../../shared/errors.ts";
import { thisHost } from "../../shared/liveness.ts";
import { log } from "../../shared/log.ts";
import { originRepo } from "../../shared/outbound/github-scope.ts";
import { type Outcome, attempt, failed, ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { load } from "../../shared/yaml.ts";
import { HOST_ID, JOIN_CODE, JOIN_MS } from "../core/host-wire.ts";
import {
  callHub,
  hubOrigin,
  isHubFingerprint,
  type HubTarget,
} from "./client.ts";
import {
  type HubCredentials,
  readHubCredentials,
  removeHubCredentials,
  replaceFile,
  withJoinLock,
  writeHubCredentials,
} from "./credentials.ts";
import { hubVersion } from "./version.ts";

interface MachineFile {
  path: string;
  originalPath: string;
  source: string;
  settings: Record<string, unknown>;
  machine: MachineConfig;
}

function readMachine(
  path: string,
): Outcome<MachineFile, "invalid" | "unreadable" | "not-found"> {
  try {
    const physical = realpathSync(path);
    const source = readFileSync(physical, "utf8");
    const machine = parseMachineConfigText(source, physical);
    if (!machine.ok) return machine;
    const settings = load(source);
    if (!isMapping(settings))
      return failed("invalid", "the dispatch machine file must be a mapping");
    return ok({
      path: physical,
      originalPath: path,
      source,
      settings,
      machine: machine.value,
    });
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? failed(
          "not-found",
          "configure the dispatch machine file before joining a hub",
        )
      : failed("unreadable", "cannot read the dispatch machine file");
  }
}

function hubLine(hub: Required<HubTarget>): string {
  return `hub: ${JSON.stringify({ url: hub.url, fingerprint: hub.fingerprint })}`;
}

const MANUAL_HUB =
  "the dispatch machine file has a hub setting to edit by hand";
const HUB_KEY = /^(?:hub|"hub"|'hub'):(?=\s|$)/;

function isDocumentEnd(line: string): boolean {
  const body = line.endsWith("\r\n")
    ? line.slice(0, -2)
    : line.endsWith("\n")
      ? line.slice(0, -1)
      : line;
  return /^\.\.\.[ \t]*(?:#[^\r\n]*)?$/.test(body);
}

/** Separate the source lines without changing their individual newline bytes. */
function sourceLines(source: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char !== "\r" && char !== "\n") continue;
    if (char === "\r" && source[index + 1] === "\n") index++;
    lines.push(source.slice(start, index + 1));
    start = index + 1;
  }
  if (start < source.length) lines.push(source.slice(start));
  return lines;
}

function replaceHubLines(
  lines: string[],
  generated: string | null,
  newline: string,
): boolean {
  const index = lines.findIndex((line) => HUB_KEY.test(line));
  if (index < 0 || lines.findLastIndex((line) => HUB_KEY.test(line)) !== index)
    return false;
  const line = lines[index];
  if (line === undefined) return false;
  const value = line.replace(HUB_KEY, "").trim();
  const block = value === "" || value.startsWith("#");
  if (!block && !(value.startsWith("{") && /\}[ \t]*(?:#.*)?$/.test(value)))
    return false;

  const preserved: string[] = [];
  let end = index + 1;
  if (block) {
    for (const child of lines.slice(end)) {
      if (/^[ \t]*(?:#|\r?$)/.test(child)) preserved.push(child);
      else if (!/^[ \t]+\S/.test(child)) break;
      end++;
    }
  }
  lines.splice(
    index,
    end - index,
    ...(generated === null ? [] : [generated + newline]),
    ...preserved,
  );
  return true;
}

function machineText(
  file: MachineFile,
  hub: Required<HubTarget> | null,
): Outcome<string, "invalid" | "unreadable"> {
  const configured = file.machine.hub;
  if (configured !== undefined && isDeepStrictEqual(configured, hub))
    return ok(file.source);
  const text = editHubText(file, hub);
  return text === null
    ? failed("invalid", MANUAL_HUB)
    : validateHubEdit(file, text, hub);
}

function editHubText(
  file: MachineFile,
  hub: Required<HubTarget> | null,
): string | null {
  const newline = file.source.includes("\r\n") ? "\r\n" : "\n";
  const lines = sourceLines(file.source);
  if (file.machine.hub !== undefined) {
    if (!replaceHubLines(lines, hub === null ? null : hubLine(hub), newline))
      return null;
  } else if (hub !== null) {
    if (Object.hasOwn(file.settings, "hub")) return null;
    appendHubLine(lines, hubLine(hub), newline);
  }
  return lines.join("");
}

function appendHubLine(lines: string[], line: string, newline: string): void {
  // Keep an explicit document terminator and any comments following it.
  const end = lines.findIndex(isDocumentEnd);
  if (end >= 0) {
    lines.splice(end, 0, line + newline);
  } else {
    if (!/[\r\n]$/.test(lines.at(-1) ?? "")) lines.push(newline);
    lines.push(line + newline);
  }
}

function validateHubEdit(
  file: MachineFile,
  text: string,
  hub: Required<HubTarget> | null,
): Outcome<string, "invalid" | "unreadable"> {
  const validated = parseMachineConfigText(text, file.path);
  if (!validated.ok) return validated;
  const expected = { ...file.settings };
  if (hub === null) delete expected.hub;
  else expected.hub = hub;
  if (
    !isDeepStrictEqual(load(text) ?? {}, expected) ||
    !isDeepStrictEqual(validated.value.hub ?? null, hub)
  )
    return failed("invalid", MANUAL_HUB);
  return ok(text);
}

function current(file: MachineFile): boolean {
  return (
    realpathSync(file.originalPath) === file.path &&
    readFileSync(file.path, "utf8") === file.source
  );
}

function setHub(file: MachineFile, text: string): Outcome<void, "unreadable"> {
  try {
    if (!current(file))
      return failed(
        "unreadable",
        "the dispatch machine file changed during enrollment",
      );
    if (text !== file.source)
      replaceFile(file.path, text, statSync(file.path).mode & 0o777);
    return ok(undefined);
  } catch {
    return failed(
      "unreadable",
      "cannot save the hub in the dispatch machine file",
    );
  }
}

function saveEnrollment(
  file: MachineFile,
  updatedText: string,
  credentials: HubCredentials,
): Outcome<void, "unreadable" | "invalid"> {
  if (!current(file))
    return failed(
      "unreadable",
      "the dispatch machine file changed during enrollment",
    );
  const saved = writeHubCredentials(credentials);
  if (!saved.ok) return saved;
  const configured = setHub(file, updatedText);
  if (configured.ok) return configured;
  const rolledBack = removeHubCredentials();
  return rolledBack.ok
    ? configured
    : failed(
        configured.failure.code,
        `${configured.failure.reason}. ${rolledBack.failure.reason}. Run jig hub leave to retry cleanup`,
        configured.failure,
      );
}

/** What this host is asking to use, as named by its configured checkouts and queues. */
export function hubScope(machine: MachineConfig): {
  repositories: string[];
  queues: string[];
} {
  const repositories = new Set<string>();
  for (const { path } of machine.repositories) {
    const repo = originRepo(path);
    if (repo !== null) repositories.add(repo.toLowerCase());
  }
  return {
    repositories: [...repositories].sort((left, right) =>
      left.localeCompare(right),
    ),
    queues: Object.keys(machine.serveDefaults ?? {}).sort((left, right) =>
      left.localeCompare(right),
    ),
  };
}

function refuse(reason: string): 1 {
  console.error(`jig hub: ${reason}`);
  return 1;
}

function token(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

function grant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 300_000 &&
    /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/.test(value)
  );
}

function startedJoin(
  value: unknown,
  fingerprint: string,
): value is {
  code: string;
  pollToken: string;
  expiresAt: number;
} {
  return (
    isMapping(value) &&
    value.fingerprint === fingerprint &&
    typeof value.code === "string" &&
    JOIN_CODE.test(value.code) &&
    token(value.pollToken) &&
    typeof value.expiresAt === "number" &&
    Number.isSafeInteger(value.expiresAt)
  );
}

async function confirmPin(
  expected: string | undefined,
  fingerprint: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (expected !== undefined) return expected === fingerprint;
  if (!process.stdin.isTTY) return false;
  const input = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const given = await input.question(
      "Enter the fingerprint confirmed by the hub administrator: ",
      { signal },
    );
    return given.trim() === fingerprint;
  } catch {
    return false;
  } finally {
    input.close();
  }
}

async function awaitApproval(
  target: Required<HubTarget>,
  pollToken: string,
  signal: AbortSignal,
): Promise<Outcome<string>> {
  while (!signal.aborted) {
    const result = await callHub<unknown>(
      target,
      "join-status",
      { pollToken },
      { signal },
    );
    if (!result.ok) return result;
    const body = result.value.body;
    if (!isMapping(body))
      return failed("invalid", "the hub gave an invalid join status");
    if (grant(body.grant)) return ok(body.grant);
    if (body.grant !== null)
      return failed("invalid", "the hub gave an invalid join grant");
    await Bun.sleep(2000);
  }
  return failed("expired", "the join code expired before approval");
}

function decryptEnrollment(
  privateKey: KeyObject,
  response: unknown,
  target: Required<HubTarget>,
): Outcome<HubCredentials, "invalid"> {
  if (
    !isMapping(response) ||
    typeof response.encrypted !== "string" ||
    !/^[A-Za-z0-9_-]{32,8192}$/.test(response.encrypted) ||
    typeof response.iv !== "string" ||
    !/^[A-Za-z0-9_-]{16}$/.test(response.iv) ||
    typeof response.ephemeralKey !== "string" ||
    !/^[A-Za-z0-9_-]{59}$/.test(response.ephemeralKey)
  )
    return failed("invalid", "the hub gave an invalid encrypted enrollment");
  try {
    const remoteKey = createPublicKey({
      key: Buffer.from(response.ephemeralKey, "base64url"),
      format: "der",
      type: "spki",
    });
    if (remoteKey.asymmetricKeyType !== "x25519")
      return failed("invalid", "the hub gave an invalid enrollment key");
    const secret = diffieHellman({ privateKey, publicKey: remoteKey });
    const derived = createHash("sha256").update(secret).digest();
    const encrypted = Buffer.from(response.encrypted, "base64url");
    const decoder = createDecipheriv(
      "aes-256-gcm",
      derived,
      Buffer.from(response.iv, "base64url"),
    );
    decoder.setAuthTag(encrypted.subarray(-16));
    const clear = Buffer.concat([
      decoder.update(encrypted.subarray(0, -16)),
      decoder.final(),
    ]);
    const value: unknown = JSON.parse(clear.toString("utf8"));
    if (
      !isMapping(value) ||
      typeof value.host !== "string" ||
      !HOST_ID.test(value.host) ||
      !token(value.credential) ||
      !token(value.watchCredential) ||
      typeof value.expiresAt !== "number" ||
      !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= currentMs()
    )
      return failed("invalid", "the hub returned invalid host credentials");
    return ok({
      host: value.host,
      credential: value.credential,
      watchCredential: value.watchCredential,
      expiresAt: value.expiresAt,
      ...target,
    });
  } catch {
    return failed("invalid", "the hub's enrollment could not be decrypted");
  }
}

export async function joinHub(
  address: string,
  fingerprint?: string,
): Promise<number> {
  if (fingerprint !== undefined && !isHubFingerprint(fingerprint))
    return refuse(
      "the hub fingerprint must be 64 lowercase hexadecimal characters",
    );
  const origin = hubOrigin(address);
  if (!origin.ok) return refuse(origin.failure.reason);
  const joined = await withJoinLock(() =>
    join(origin.value.origin, fingerprint),
  );
  return joined.ok ? joined.value : refuse(joined.failure.reason);
}

function prepareJoin(target: HubTarget): Outcome<MachineFile> {
  const file = readMachine(machineConfigPath());
  if (!file.ok) return file;
  const old = readHubCredentials();
  if (!old.ok) return old;
  if (file.value.machine.hub !== undefined && old.value !== null)
    return failed(
      "invalid",
      "this host is already enrolled. Run jig hub leave before joining again",
    );
  const editable = machineText(file.value, {
    url: target.url,
    fingerprint: target.fingerprint ?? "0".repeat(64),
  });
  return editable.ok ? file : editable;
}

async function requestEnrollment(
  initial: HubTarget,
  machine: MachineConfig,
): Promise<Outcome<HubCredentials>> {
  const version = attempt(
    "unreadable",
    "cannot read the host's Jig release",
    hubVersion,
  );
  if (!version.ok) return version;
  const key = generateKeyPairSync("x25519");
  const publicKey = key.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  const host = thisHost();
  const request = {
    ...hubScope(machine),
    ...version.value,
    name: host.host,
    user: userInfo().username,
    machineId: host.hostId,
    publicKey,
  };
  const start = await callHub<unknown>(initial, "join", request);
  if (!start.ok) return start;
  const target = { url: initial.url, fingerprint: start.value.fingerprint };
  const approval = await approveRequest(
    target,
    start.value.body,
    initial.fingerprint,
  );
  if (!approval.ok) return approval;
  const { grant, signal } = approval.value;
  const redeemed = await callHub<unknown>(
    target,
    "join-redeem",
    { grant, publicKey },
    { signal },
  );
  if (!redeemed.ok)
    return failed(
      redeemed.failure.code,
      `${redeemed.failure.reason}. Start a new join if this grant was consumed`,
    );
  return decryptEnrollment(key.privateKey, redeemed.value.body, target);
}

async function approveRequest(
  target: Required<HubTarget>,
  body: unknown,
  expected: string | undefined,
): Promise<Outcome<{ grant: string; signal: AbortSignal }>> {
  if (!startedJoin(body, target.fingerprint))
    return failed("invalid", "the hub gave an invalid join code");
  const remaining = Math.min(JOIN_MS, body.expiresAt - currentMs());
  if (remaining <= 0)
    return failed("expired", "the hub gave an expired join code");
  const signal = AbortSignal.timeout(remaining);
  console.log(
    `Join code: ${body.code}\nHub fingerprint: ${target.fingerprint}`,
  );
  if (!(await confirmPin(expected, target.fingerprint, signal)))
    return failed(
      "invalid",
      "the hub fingerprint was not confirmed. Use --fingerprint for unattended enrollment",
    );
  const approval = await awaitApproval(target, body.pollToken, signal);
  return approval.ok ? ok({ grant: approval.value, signal }) : approval;
}

async function join(
  url: string,
  fingerprint: string | undefined,
): Promise<number> {
  const initial = {
    url,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
  const file = prepareJoin(initial);
  if (!file.ok) return refuse(file.failure.reason);
  const credentials = await requestEnrollment(initial, file.value.machine);
  if (!credentials.ok) return refuse(credentials.failure.reason);
  const target = { url, fingerprint: credentials.value.fingerprint };
  const text = machineText(file.value, target);
  if (!text.ok) return refuse(text.failure.reason);
  const saved = saveEnrollment(file.value, text.value, credentials.value);
  if (!saved.ok) return refuse(saved.failure.reason);
  console.log(`Enrolled as host ${credentials.value.host}.`);
  return 0;
}

const CLEAR_OWNERS =
  "set owner: false for every repository in the dispatch machine file before leaving the hub";

async function checkLeave(machine: MachineConfig): Promise<Outcome<void>> {
  if (!machine.repositories.some(({ owner }) => owner)) return ok(undefined);
  const credentials = readHubCredentials();
  if (!credentials.ok) return failed("invalid", CLEAR_OWNERS);
  const target = machine.hub ?? credentials.value;
  if (target === null) return ok(undefined);
  const root = stateRoot();
  const current = credentials.value;
  if (
    ownerModeKnown(root, target.fingerprint) ||
    current === null ||
    current.fingerprint !== target.fingerprint ||
    current.url !== target.url
  )
    return failed("invalid", CLEAR_OWNERS);

  // Empty renew verifies support without changing leases or offering a credential rotation.
  const renewed = await callHub<unknown>(
    target,
    "renew",
    { leases: [], ownerRepositories: [] },
    { credential: current.credential },
  );
  const answer = renewed.ok ? renewed.value.body : null;
  return legacyRenewal(answer, root, target.fingerprint)
    ? ok(undefined)
    : failed("invalid", CLEAR_OWNERS);
}

function legacyRenewal(
  answer: unknown,
  root: string,
  fingerprint: string,
): boolean {
  if (
    !isMapping(answer) ||
    !Array.isArray(answer.leases) ||
    answer.leases.length !== 0
  )
    return false;
  if (
    Object.hasOwn(answer, "ownerAt") ||
    Object.hasOwn(answer, "ownerLeases")
  ) {
    const saved = keepOwnerMode(root, fingerprint);
    if (!saved.ok) log.warn(saved.failure.reason);
    return false;
  }
  return !ownerModeKnown(root, fingerprint);
}

export async function leaveHub(): Promise<number> {
  const left = await withJoinLock(async () => {
    const file = readMachine(machineConfigPath());
    if (!file.ok) {
      const { code, reason } = file.failure;
      if (code !== "not-found") return refuse(reason);
      const removed = removeHubCredentials();
      return removed.ok ? 0 : refuse(removed.failure.reason);
    }
    const permitted = await checkLeave(file.value.machine);
    if (!permitted.ok) return refuse(permitted.failure.reason);
    const text = machineText(file.value, null);
    if (!text.ok) return refuse(text.failure.reason);
    const configured = setHub(file.value, text.value);
    if (!configured.ok) return refuse(configured.failure.reason);
    const removed = removeHubCredentials();
    return removed.ok ? 0 : refuse(removed.failure.reason);
  });
  if (!left.ok) return refuse(left.failure.reason);
  if (left.value === 0)
    console.log("The host's local hub enrollment was removed.");
  return left.value;
}
