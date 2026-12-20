// Scope: the administrator's commands on the server: approve a join, look at
// hosts, change a grant and revoke a host (OP-ID-03 and OP-ID-09). Each one
// asks the running Hub, which makes the decision.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { administrationSocket } from "./administration-channel.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

const COMMANDS = ["joins", "approve", "hosts", "grant", "revoke"] as const;
type Command = (typeof COMMANDS)[number];

export const isAdministration = (
  command: string | undefined,
): command is Command => COMMANDS.some((name) => name === command);

// A revocation waits for every partition, so it can take several seconds.
const ANSWER_MS = 30_000;

/** The message one command line stands for. */
function commandMessage(command: Command, args: string[]): object {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "key-fingerprint": { type: "string" },
      "encryption-key-fingerprint": { type: "string" },
      scope: { type: "string" },
      host: { type: "string" },
      "owner-eligible": { type: "boolean" },
    },
  });
  const [first, second, ...extra] = positionals;
  const named =
    command === "revoke" ? 2 : Number(/approve|grant/.test(command));
  if (positionals.length !== named || extra.length)
    throw new Refusal("invalid-configuration");
  const scope = values.scope
    ? { scope: JSON.parse(readFileSync(values.scope, "utf8")) }
    : {};
  const ownerEligible = values["owner-eligible"] === true;
  switch (command) {
    case "approve":
      return {
        command,
        userCode: first?.toUpperCase(),
        keyFingerprint: values["key-fingerprint"],
        encryptionKeyFingerprint: values["encryption-key-fingerprint"],
        hostId: values.host,
        ownerEligible,
        ...scope,
      };
    case "grant":
      return { command, hostId: first, ownerEligible, ...scope };
    case "revoke":
      if (first !== "host") throw new Refusal("invalid-configuration");
      return { command: "revoke-host", hostId: second };
    default:
      return { command };
  }
}

async function ask(databasePath: string, message: object) {
  let answer: unknown;
  try {
    const response = await fetch("http://administration/", {
      unix: administrationSocket(databasePath),
      method: "POST",
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    answer = await response.json();
  } catch (cause) {
    throw new Refusal("hub-unreachable", cause);
  }
  return answer as
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly code: string; readonly reason: string };
}

/** Run one command against the Hub of this configuration and print its answer. */
export async function administer(command: Command, args: string[]) {
  try {
    const [file, ...rest] = args;
    if (!file) throw new Refusal("invalid-configuration");
    const { storage } = checked("invalid-configuration", () =>
      readConfig(file),
    );
    const message = checked("invalid-configuration", () =>
      commandMessage(command, rest),
    );
    const answer = await ask(storage.databasePath, {
      ...message,
      instanceId: storage.instance.instanceId,
      actor: userInfo().username,
    });
    if (answer.ok) return console.log(JSON.stringify(answer.value));
    console.error(`${answer.code}: ${answer.reason}`);
  } catch (error) {
    console.error(diagnostic(error));
  }
  process.exitCode = 1;
}
