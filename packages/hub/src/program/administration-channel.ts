// Scope: the running Hub's local administration socket. Only the operating
// system account that runs the Hub can open its directory, and no listener
// address reaches it. A second process must not open the storage itself: that
// would fence the Hub it means to administer.
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { connect } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { type HostScope, isHostScope } from "@jig/protocol/contract";
import type { LogEventRegistry } from "../core/log-record.ts";
import type { BoundedLogger } from "../core/logger.ts";
import { NotShown } from "../effects/administration.ts";
import { ReasonEvidenceError } from "../identity/administration.ts";
import type { Administration } from "../identity/index.ts";
import { quarantineEnd } from "../server/quarantine.ts";
import { RequestRefusal } from "../server/refusal.ts";
import {
  type Input,
  integer,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";
import type { Dispatch, IssueName } from "./dispatch.ts";
import { effectCommands } from "./effect-commands.ts";
import { Refusal } from "./failure.ts";
import type { JiraConsents } from "./jira-callback.ts";
import type { JiraStanding } from "./jira-standing.ts";
import type { PrioritiesCommand } from "./priorities-command.ts";
import type { RolloutCommands } from "./rollout-commands.ts";
import type { SourceBindingCommands } from "./source-binding-commands.ts";
import type { TakeOver } from "./take-over.ts";
import { teamCommands } from "./team-commands.ts";
import { viewerCommands } from "./viewer-commands.ts";

/** What the Hub logs of a removal. Its schema has no field for the text. */
export const ADMINISTRATION_LOG_EVENTS = {
  "hub.administration": {
    action: { codes: ["request-reason-remove"] },
    actor: "identifier",
    target: "identifier",
    outcome: { codes: ["removed", "already-removed"] },
  },
} as const satisfies LogEventRegistry;

export type AdministrationAudit = {
  readonly action: "request-reason-remove";
  readonly actor: string;
  readonly target: string;
  readonly outcome: "removed" | "already-removed";
};

/** How the Hub's log hears of a defect and of a removal, in the order in which
 * `openAdministration` takes them. */
export const logAdministration = (logger: Pick<BoundedLogger, "log">) =>
  [
    () =>
      logger.log({
        level: "error",
        event: "hub.defect",
        fields: { phase: "administration" },
      }),
    (fields: AdministrationAudit) =>
      logger.log({ level: "info", event: "hub.administration", fields }),
  ] as const;

const MAX_BODY = 1_048_576;

const administrationDirectory = (databasePath: string) =>
  `${databasePath}.admin`;

// Each Hub names its socket after its fence token, which only rises, so one
// that was fenced can neither replace nor remove the socket of its successor.
const socketTokens = (directory: string) =>
  readdirSync(directory)
    .filter((name) => /^\d+$/.test(name))
    .map(Number);

/** The socket of the Hub that took the fence last. */
export function administrationSocket(databasePath: string): string {
  const directory = administrationDirectory(databasePath);
  return join(directory, String(Math.max(0, ...socketTokens(directory))));
}

/** Whether a process still listens on this socket. The system refuses a file
 * that a killed Hub left, and still takes a caller for a Hub that is frozen. */
function isListening(path: string): Promise<boolean> {
  const { promise, resolve, reject } = Promise.withResolvers<boolean>();
  const socket = connect({ path });
  socket.once("connect", () => resolve(true));
  socket.once("error", (error: NodeJS.ErrnoException) => {
    // A Hub that is frozen or busy, with its queue of callers full.
    if (error.code === "EAGAIN") resolve(true);
    else if (/^(ECONNREFUSED|ENOENT|ENOTSOCK)$/.test(error.code ?? ""))
      resolve(false);
    else reject(error);
  });
  return promise.finally(() => socket.destroy());
}

/** Whether a Hub of this machine lives that administers this database, also
 * one without any session on its database server just now. It sends nothing.
 * It refuses, and names the path, when it may not look or ask. */
export async function hasLivingHub(databasePath: string): Promise<boolean> {
  const directory = administrationDirectory(databasePath);
  let tokens: number[];
  try {
    tokens = socketTokens(directory);
  } catch (cause) {
    // Any other error can hide a Hub, as that of a closed folder above does.
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw Refusal.unaskedHub(directory, "folder", cause);
  }
  for (const token of tokens) {
    const path = join(directory, String(token));
    try {
      if (await isListening(path)) return true;
    } catch (cause) {
      throw Refusal.unaskedHub(path, "socket", cause);
    }
  }
  return false;
}

function scopeIn(input: Input): HostScope {
  if (!isHostScope(input.scope)) throw new InvalidCommand("invalid scope");
  return input.scope;
}

/** What the commands act on. */
export type Operations = Administration & {
  readonly hasJira?: boolean | undefined;
  readonly dispatch?: Dispatch;
  readonly takeOver?: TakeOver;
  readonly priorities?: PrioritiesCommand | undefined;
  readonly bindings?: SourceBindingCommands | undefined;
  readonly rollout?: RolloutCommands;
  readonly modelPerformance?: () => unknown;
  readonly reviewerHealth?: () => unknown;
  readonly jiraConsents?: JiraConsents;
  readonly jiraStanding?: JiraStanding | undefined;
  readonly releases?: ((repo: string) => Promise<unknown>) | undefined;
};

const ISSUE = /^([a-z0-9._-]+\/[a-z0-9._-]+)#([1-9]\d{0,8})$/;

function numbered(value: string): IssueName | undefined {
  const [, repo, number] = ISSUE.exec(value.toLowerCase()) ?? [];
  return repo && number ? { repo, number } : undefined;
}

function nameIn(input: Input, field: string, what: string): IssueName {
  const name = numbered(text(input, field));
  if (!name)
    throw new InvalidCommand(
      `name the ${what} as <owner>/<repository>#<number>`,
    );
  return name;
}

/** As Linear or Jira shows it. A Jira project key may hold an underscore. */
const KEY = /^[A-Za-z][A-Za-z0-9_]*-[1-9]\d*$/;

/** The issue that a person names for a pull request: one of the same
 * repository, or the key that its tracker gives it. */
function issueBehind(input: Input, repo: string): string | undefined {
  if (input.issue === undefined) return undefined;
  const named = text(input, "issue");
  if (KEY.test(named)) return named.toUpperCase();
  const issue = numbered(named);
  if (issue?.repo !== repo)
    throw new InvalidCommand(
      "name the issue as <owner>/<repository>#<number> in the repository of the pull request, or by its tracker key",
    );
  return issue.number;
}

const noSource = () =>
  new RefusedCommand("not-bound", "no GitHub issue source is configured");

function bindingsOf({ bindings }: Operations): SourceBindingCommands {
  if (!bindings)
    throw new RefusedCommand("not-found", "the configuration has no sources");
  return bindings;
}

function consentsOf({ jiraConsents }: Operations): JiraConsents {
  if (!jiraConsents) throw new InvalidCommand("unknown command");
  return jiraConsents;
}

function standingOf({ jiraStanding }: Operations): JiraStanding {
  if (!jiraStanding)
    throw new RefusedCommand("not-found", "the configuration has no sources");
  return jiraStanding;
}

const commands: Readonly<
  Record<string, (operations: Operations, input: Input) => unknown>
> = {
  ...viewerCommands,
  ...teamCommands,
  "reviewer-health": (operations) => {
    if (!operations.reviewerHealth) throw noSource();
    return operations.reviewerHealth();
  },
  "model-performance": (operations) => {
    if (!operations.modelPerformance)
      throw new InvalidCommand("unknown command");
    return operations.modelPerformance();
  },
  releases: (operations, input) => {
    if (!operations.releases) throw noSource();
    return operations.releases(text(input, "repository"));
  },
  dispatch: (operations, input) => {
    if (!operations.dispatch) throw noSource();
    const named = text(input, "issue");
    if (KEY.test(named))
      return operations.dispatch({ key: named.toUpperCase() });
    const issue = numbered(named);
    if (!issue)
      throw new InvalidCommand(
        operations.hasJira
          ? "name the issue as <owner>/<repository>#<number>, or by its tracker key"
          : "name the issue as <owner>/<repository>#<number>, or by its Linear key",
      );
    return operations.dispatch(issue);
  },
  "take-over": (operations, input) => {
    if (!operations.takeOver) throw noSource();
    const pull = nameIn(input, "pull", "pull request");
    const issue = issueBehind(input, pull.repo);
    return operations.takeOver({
      ...pull,
      actor: text(input, "actor"),
      ...(issue === undefined ? {} : { issue }),
    });
  },
  priorities: (operations, input) => {
    if (!operations.priorities) throw noSource();
    return operations.priorities(input);
  },
  ...effectCommands,
  "jira-consent-register": (operations, input) =>
    consentsOf(operations).register(input),
  "jira-consent-collect": (operations, input) =>
    consentsOf(operations).collect(input),
  "jira-consent-end": (operations, input) => consentsOf(operations).end(input),
  "jira-sign-in-request": (operations) => standingOf(operations).request(),
  "jira-sign-in-standing": (operations, input) =>
    standingOf(operations).tell(input),
  "bind-source-bind": (operations, input) =>
    bindingsOf(operations).bind(
      text(input, "target"),
      text(input, "actor"),
      input.repository === undefined ? undefined : text(input, "repository"),
    ),
  "bind-source-remove": (operations, input) =>
    bindingsOf(operations).remove(text(input, "target"), text(input, "actor")),
  "bind-source-read": (operations, input) =>
    bindingsOf(operations).read(text(input, "target")),
  "bind-source-list": (operations) => bindingsOf(operations).list(),
  "bind-source-confirm": (operations, input) =>
    bindingsOf(operations).confirm(text(input, "target"), text(input, "actor")),
  "bind-source-to-registry": (operations, input) =>
    bindingsOf(operations).toRegistry(
      text(input, "target"),
      text(input, "actor"),
    ),
  "bind-source-from-registry": (operations, input) =>
    bindingsOf(operations).fromRegistry(
      text(input, "target"),
      text(input, "actor"),
      input.withoutOutsideCheck === true,
    ),
  "give-back": (operations, input) =>
    bindingsOf(operations).giveBack(
      text(input, "target"),
      text(input, "actor"),
      input.stop === true,
      input.handoff === undefined
        ? undefined
        : integer(input, "handoff", Number.MAX_SAFE_INTEGER),
    ),
  "take-back": (operations, input) =>
    bindingsOf(operations).takeBack(
      text(input, "target"),
      text(input, "actor"),
      input.otherStopped === true,
    ),
  rollout: (operations, input) => {
    if (!operations.rollout) throw new InvalidCommand("unknown command");
    return operations.rollout(input);
  },
  joins: (operations) => operations.joins(),
  hosts: (operations) => operations.hosts(),
  approve: async (operations, input) => {
    const { status, attempts, ...approved } = await operations.approve({
      userCode: text(input, "userCode"),
      keyFingerprint: text(input, "keyFingerprint"),
      encryptionKeyFingerprint: text(input, "encryptionKeyFingerprint"),
      ownerEligible: input.ownerEligible === true,
      actor: text(input, "actor"),
      ...(input.scope === undefined ? {} : { scope: scopeIn(input) }),
      ...(input.hostId === undefined
        ? {}
        : { rejoinHostId: text(input, "hostId") }),
    });
    if (status !== "approved")
      throw new InvalidCommand(
        status === "denied"
          ? "the fingerprints do not match, and the join is now denied"
          : `the fingerprints do not match (attempt ${attempts})`,
      );
    return { status, attempts, ...approved };
  },
  "rename-host": (operations, input) => {
    const label = text(input, "label").trim();
    if (
      !label ||
      Array.from(label).length > 128 ||
      /[\p{Cc}\p{Cf}]/u.test(label)
    )
      throw new InvalidCommand(
        "host name must contain 1 to 128 printable characters",
      );
    return operations.renameHost(text(input, "hostId"), label);
  },
  grant: (operations, input) =>
    operations.changeGrant({
      hostId: text(input, "hostId"),
      scope: scopeIn(input),
      ownerEligible: input.ownerEligible === true,
      actor: text(input, "actor"),
    }),
  "revoke-host": (operations, input) =>
    operations.revokeHost({
      hostId: text(input, "target"),
      actor: text(input, "actor"),
    }),
  "reason-show": (operations, input) =>
    operations.requestReason({
      requestId: text(input, "requestId"),
    }),
  "reason-remove": (operations, input) => {
    // Keep the command shape explicit, but do not use its asserted identity.
    text(input, "actor");
    return operations.removeRequestReason({
      requestId: text(input, "requestId"),
      // Socket access identifies the Hub's local operating-system account;
      // command JSON is untrusted even within that account.
      actor: userInfo().username,
    });
  },
};

/** What gives a host or a viewer something new, work included. A quarantined Hub refuses it,
 * and still answers what it holds and revokes. */
const ADMISSIONS = new Set([
  "approve",
  "grant",
  "allow",
  "token",
  "team-set",
  "dispatch",
  "take-over",
]);

class AdmissionsHeld extends Error {}

async function perform(operations: Operations, input: Input) {
  const { command } = input;
  const run =
    typeof command === "string" && Object.hasOwn(commands, command)
      ? commands[command]
      : undefined;
  if (!run) throw new InvalidCommand("unknown command");
  const quarantine = operations.quarantine();
  if (quarantine.active && ADMISSIONS.has(String(command)))
    throw new AdmissionsHeld(
      `nothing new is admitted until ${quarantineEnd(quarantine)}`,
    );
  return await run(operations, input);
}

async function readCommand(request: IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new InvalidCommand("command too large");
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (cause) {
    throw new InvalidCommand("command is not JSON", { cause });
  }
  if (typeof value !== "object" || value === null)
    throw new InvalidCommand("command is not a JSON object");
  return value as Input;
}

/** What the command line may print. A defect's own message stays in the log. */
function refusal(error: unknown, onDefect: (cause: unknown) => void) {
  if (error instanceof InvalidCommand)
    return { code: "invalid-request", reason: error.message };
  if (error instanceof RefusedCommand)
    return { code: error.code, reason: error.message };
  if (error instanceof AdmissionsHeld)
    return { code: "quarantine-active", reason: error.message };
  if (error instanceof NotShown)
    return { code: "reconciliation-proof-invalid", reason: error.message };
  if (error instanceof ReasonEvidenceError)
    return { code: error.code, reason: error.message };
  if (
    error instanceof RequestRefusal &&
    error.failure.code !== "internal-defect"
  )
    return { code: error.failure.code, reason: error.failure.reason };
  onDefect(error);
  return { code: "internal-defect", reason: "The Hub could not finish" };
}

function removalAudit(
  command: Input,
  value: unknown,
): AdministrationAudit | undefined {
  if (command.command !== "reason-remove") return undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const result = value as Record<string, unknown>;
  if (
    result.state !== "removed" ||
    typeof result.requestId !== "string" ||
    typeof result.removedBy !== "string"
  )
    return undefined;
  return {
    action: "request-reason-remove",
    actor: result.removedBy,
    target: result.requestId,
    outcome: result.alreadyRemoved === true ? "already-removed" : "removed",
  };
}

/** The caller took the coordinator's fence with this token, so a socket with a
 * lower one belongs to a Hub that is gone or can no longer decide. */
export async function openAdministration(
  {
    databasePath,
    instanceId,
    fenceToken,
  }: {
    readonly databasePath: string;
    readonly instanceId: string;
    readonly fenceToken: number;
  },
  operations: Operations,
  onDefect: (cause: unknown) => void,
  onAudit?: (record: AdministrationAudit) => void,
): Promise<AsyncDisposable> {
  const directory = administrationDirectory(databasePath);
  const path = join(directory, String(fenceToken));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory())
    throw new InvalidCommand("the administration path is not a directory");
  chmodSync(directory, 0o700);
  const server = createServer(async (request, response) => {
    let body: object;
    try {
      const command = await readCommand(request);
      if (command.instanceId !== instanceId)
        throw new RequestRefusal("instance-mismatch");
      const value = await perform(operations, command);
      const audit = removalAudit(command, value);
      if (audit) {
        try {
          onAudit?.(audit);
        } catch (cause) {
          onDefect(cause);
        }
      }
      body = { ok: true, value };
    } catch (error) {
      body = { ok: false, ...refusal(error, onDefect) };
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(body));
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  for (const token of socketTokens(directory))
    if (token <= fenceToken)
      rmSync(join(directory, String(token)), { force: true });
  server.listen(path, listening.resolve);
  await listening.promise;
  chmodSync(path, 0o600);
  return {
    async [Symbol.asyncDispose]() {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      await closed.promise;
      rmSync(path, { force: true });
    },
  };
}
