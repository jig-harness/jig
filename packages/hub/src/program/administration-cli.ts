// Scope: the administrator's commands on the server: approve a join, look at
// hosts and viewers, change their grants, issue a viewer token, and revoke any
// of them (OP-ID-03, OP-ID-09 and OP-ID-13). Each one asks the running Hub,
// which makes the decision.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { administrationSocket } from "./administration-channel.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

const COMMANDS = [
  "joins",
  "approve",
  "hosts",
  "escalations",
  "resolve",
  "grant",
  "revoke",
  "viewers",
  "allow",
  "token",
] as const;
type Command = (typeof COMMANDS)[number];

export const isAdministration = (
  command: string | undefined,
): command is Command => COMMANDS.some((name) => name === command);

// A revocation waits for every partition, so it can take several seconds.
const ANSWER_MS = 30_000;

type Values = ReturnType<typeof readArguments>["values"];

function readArguments(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      "key-fingerprint": { type: "string" },
      "encryption-key-fingerprint": { type: "string" },
      scope: { type: "string" },
      host: { type: "string" },
      "owner-eligible": { type: "boolean" },
      days: { type: "string", default: "90" },
      class: { type: "string" },
      label: { type: "string", default: "administrator" },
      hours: { type: "string", default: "24" },
    },
  });
}

const scopeFile = ({ scope }: Values) =>
  scope ? { scope: JSON.parse(readFileSync(scope, "utf8")) } : {};

const terms = (values: Values) => ({
  ownerEligible: values["owner-eligible"] === true,
  ...scopeFile(values),
});

/** What each command takes besides the configuration file, and its message. */
const messages: Record<
  Command,
  { readonly takes: number; message(values: Values, named: string[]): object }
> = {
  escalations: { takes: 0, message: () => ({ command: "escalations" }) },
  resolve: {
    takes: 1,
    message: (_values, [file]) => ({
      command: "resolve",
      decision: JSON.parse(readFileSync(file ?? "", "utf8")),
    }),
  },
  joins: { takes: 0, message: () => ({ command: "joins" }) },
  hosts: { takes: 0, message: () => ({ command: "hosts" }) },
  approve: {
    takes: 1,
    message: (values, [userCode]) => ({
      command: "approve",
      userCode: userCode?.toUpperCase(),
      keyFingerprint: values["key-fingerprint"],
      encryptionKeyFingerprint: values["encryption-key-fingerprint"],
      hostId: values.host,
      ...terms(values),
    }),
  },
  grant: {
    takes: 1,
    message: (values, [hostId]) => ({
      command: "grant",
      hostId,
      ...terms(values),
    }),
  },
  revoke: {
    takes: 2,
    message: (_values, [kind, target]) => ({
      command: `revoke-${kind}`,
      target,
    }),
  },
  viewers: { takes: 0, message: () => ({ command: "viewers" }) },
  allow: {
    takes: 1,
    message: (values, [viewer]) => ({
      command: "allow",
      viewer,
      days: Number(values.days),
      ...scopeFile(values),
    }),
  },
  token: {
    takes: 1,
    message: (values, [viewer]) => ({
      command: "token",
      viewer,
      tokenClass: values.class,
      label: values.label,
      hours: Number(values.hours),
    }),
  },
};

/** The message one command line stands for. */
function commandMessage(command: Command, args: string[]): object {
  const { values, positionals } = readArguments(args);
  const { takes, message } = messages[command];
  if (positionals.length !== takes) throw new Refusal("invalid-configuration");
  return message(values, positionals);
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

/** JSON for a terminal. Another machine chose some of the names in it, so every
 * character that could steer or disguise what the terminal shows is escaped. */
const printable = (value: unknown) =>
  JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    Array.from(
      { length: character.length },
      (_, index) =>
        `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`,
    ).join(""),
  );

/** Run one command against the Hub of this configuration and print its answer. */
export async function administer(command: Command, args: string[]) {
  try {
    const [file, ...rest] = args;
    if (!file) throw new Refusal("invalid-configuration");
    const { storage } = checked("invalid-configuration", () =>
      readConfig(file, "provision"),
    );
    const message = checked("invalid-configuration", () =>
      commandMessage(command, rest),
    );
    const answer = await ask(storage.databasePath, {
      ...message,
      instanceId: storage.instance.instanceId,
      actor: userInfo().username,
    });
    if (answer.ok) return console.log(printable(answer.value));
    console.error(`${answer.code}: ${answer.reason}`);
  } catch (error) {
    console.error(diagnostic(error));
  }
  process.exitCode = 1;
}
