// Scope: the running Hub's local administration socket. Only the operating
// system account that runs the Hub can open its directory, and no listener
// address reaches it. A second process must not open the storage itself: that
// would fence the Hub it means to administer.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { type HostScope, isHostScope } from "@jig/protocol/contract";
import type { Administration } from "../identity/administration.ts";
import { RequestRefusal } from "../server/refusal.ts";

const MAX_BODY = 1_048_576;

export const administrationSocket = (databasePath: string) =>
  join(`${databasePath}.admin`, "socket");

class InvalidCommand extends Error {}

type Input = Readonly<Record<string, unknown>>;

function text(input: Input, field: string): string {
  const value = input[field];
  if (typeof value !== "string" || !value || value.length > 256)
    throw new InvalidCommand(`invalid ${field}`);
  return value;
}

function scopeIn(input: Input): HostScope {
  if (!isHostScope(input.scope)) throw new InvalidCommand("invalid scope");
  return input.scope;
}

async function perform(
  operations: Administration,
  command: unknown,
  input: Input,
) {
  switch (command) {
    case "joins":
      return operations.joins();
    case "hosts":
      return operations.hosts();
    case "approve":
      return await operations.approve({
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
    case "grant":
      return await operations.changeGrant({
        hostId: text(input, "hostId"),
        scope: scopeIn(input),
        ownerEligible: input.ownerEligible === true,
        actor: text(input, "actor"),
      });
    case "revoke-host":
      return await operations.revokeHost({
        hostId: text(input, "hostId"),
        actor: text(input, "actor"),
      });
    default:
      throw new InvalidCommand("unknown command");
  }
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
  if (
    error instanceof RequestRefusal &&
    error.failure.code !== "internal-defect"
  )
    return { code: error.failure.code, reason: error.failure.reason };
  onDefect(error);
  return { code: "internal-defect", reason: "The Hub could not finish" };
}

/** The caller holds the coordinator's fence, so a socket left here belongs to
 * a Hub that is gone or can no longer decide. */
export async function openAdministration(
  databasePath: string,
  instanceId: string,
  operations: Administration,
  onDefect: (cause: unknown) => void,
): Promise<AsyncDisposable> {
  const path = administrationSocket(databasePath);
  const directory = `${databasePath}.admin`;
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
      body = {
        ok: true,
        value: await perform(operations, command.command, command),
      };
    } catch (error) {
      body = { ok: false, ...refusal(error, onDefect) };
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(body));
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  // Closing a server removes the path it listened on. Moving the socket into
  // place leaves the one of a Hub that takes over out of this one's reach.
  const own = join(directory, randomBytes(3).toString("hex"));
  server.listen(own, listening.resolve);
  await listening.promise;
  const { ino } = lstatSync(own);
  renameSync(own, path);
  return {
    async [Symbol.asyncDispose]() {
      if (lstatSync(path, { throwIfNoEntry: false })?.ino === ino)
        rmSync(path, { force: true });
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      await closed.promise;
    },
  };
}
