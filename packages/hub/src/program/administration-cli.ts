// Scope: the administrator's commands on the server: approve a join, look at
// hosts and viewers, change their grants, issue a viewer token, revoke any of
// them (OP-ID-03, OP-ID-09 and OP-ID-13), offer an issue, and decide an
// unsettled effect (OP-EFF-04). The running Hub makes each decision.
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
  "grant",
  "revoke",
  "viewers",
  "allow",
  "token",
  "dispatch",
  "resolve-effect",
  "rollout",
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
      applied: { type: "string" },
      "not-applied": { type: "boolean" },
      "merge-contradiction": { type: "boolean" },
      checked: { type: "string" },
      sender: { type: "string" },
      destination: { type: "string" },
      installation: { type: "string" },
      limit: { type: "string" },
      "package-digest": { type: "string" },
      transition: { type: "string" },
      preauthorize: { type: "boolean" },
      scopes: { type: "string" },
      installations: { type: "string" },
      "max-unavailable": { type: "string", default: "1" },
      "window-start": { type: "string" },
      "window-end": { type: "string" },
      "announce-pause": { type: "boolean" },
      "expires-at": { type: "string" },
      reason: { type: "string" },
      halt: { type: "boolean" },
      "expected-generation": { type: "string" },
      "from-step": { type: "string" },
      "to-step": { type: "string" },
      hosts: { type: "string" },
      reservation: { type: "string" },
      "active-manifest": { type: "string" },
      "verified-step": { type: "string" },
      successor: { type: "string" },
      "target-manifest": { type: "string" },
      "backup-digest": { type: "string" },
      "excluded-writers-verified": { type: "boolean" },
      "target-verified": { type: "boolean" },
    },
  });
}

const csv = (raw: string | undefined): string[] =>
  raw
    ? raw
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

const rolloutCommandBuilders: Readonly<
  Record<string, (values: Values, target: string | undefined) => object>
> = {
  status: (values) => ({
    command: "rollout-status",
    ...(values.installation ? { installationId: values.installation } : {}),
  }),
  inventory: () => ({ command: "rollout-inventory" }),
  audit: (values) => ({
    command: "rollout-audit",
    ...(values.limit ? { limit: Number(values.limit) } : {}),
  }),
  "viewer-sessions": (values) => ({
    command: "rollout-viewer-sessions",
    ...(values["package-digest"]
      ? { packageDigest: values["package-digest"] }
      : {}),
  }),
  "register-manifest": (_values, target) =>
    readRolloutArtifact("register-manifest", target),
  "register-transition": (_values, target) =>
    readRolloutArtifact("register-transition", target),
  revoke: (_values, target) => readRolloutArtifact("revoke", target),
  approve: (values, target) => ({
    command: "rollout-approve",
    transitionId: target ?? values.transition,
    preauthorized: values.preauthorize === true,
    scopes: csv(values.scopes),
    installations: csv(values.installations),
    maxUnavailable: Number(values["max-unavailable"]),
    ...(values["window-start"]
      ? { windowStartMs: Number(values["window-start"]) }
      : {}),
    ...(values["window-end"]
      ? { windowEndMs: Number(values["window-end"]) }
      : {}),
    announcedPause: values["announce-pause"] === true,
    expiresAtMs: Number(
      values["expires-at"] ??
        Temporal.Now.instant().epochMilliseconds +
          Number(values.hours) * 3_600_000,
    ),
  }),
  pause: (values, target) => ({
    command: "rollout-pause",
    reason: target ?? values.reason ?? "operator pause",
    halt: values.halt === true,
  }),
  resume: () => ({ command: "rollout-resume" }),
  reserve: (values, target) => ({
    command: "rollout-reserve",
    expectedRolloutGeneration: Number(values["expected-generation"]),
    transitionId: target ?? values.transition,
    fromStep: values["from-step"],
    toStep: values["to-step"],
    hostIds: csv(values.hosts),
  }),
  "fence-host": (values, target) => ({
    command: "rollout-fence-host",
    reservationId: values.reservation,
    hostId: target ?? values.host,
    reason: values.reason ?? "offline switch acknowledgment lost",
  }),
  "reconcile-host": (values, target) => ({
    command: "rollout-reconcile-host",
    hostId: target ?? values.host,
    activeManifestDigest: values["active-manifest"],
    verifiedStep: values["verified-step"],
    ...(values.transition ? { viaTransitionId: values.transition } : {}),
  }),
  "admit-viewer-exchange": (_values, target) => ({
    command: "rollout-admit-viewer-exchange",
    version: Number(target),
  }),
  "withdraw-viewer-exchange": (values, target) => ({
    command: "rollout-withdraw-viewer-exchange",
    version: Number(target),
    successorVersion: Number(values.successor),
  }),
  "handover-prepare": (values, target) => ({
    command: "rollout-handover-prepare",
    targetManifestDigest: target ?? values["target-manifest"],
    ...(values.transition ? { transitionId: values.transition } : {}),
    ...(values["from-step"] ? { fromStep: values["from-step"] } : {}),
    ...(values["to-step"] ? { toStep: values["to-step"] } : {}),
    ...(values["backup-digest"]
      ? { backupDigest: values["backup-digest"] }
      : {}),
  }),
  "outage-schedule": (values, target) => ({
    command: "rollout-outage-schedule",
    transitionId: target ?? values.transition,
    scopes: csv(values.scopes),
    windowStartMs: Number(values["window-start"]),
    windowEndMs: Number(values["window-end"]),
    ...(values["backup-digest"]
      ? { backupDigest: values["backup-digest"] }
      : {}),
  }),
  "outage-reopen": (values) => ({
    command: "rollout-outage-reopen",
    backupDigest: values["backup-digest"],
    excludedWritersVerified: values["excluded-writers-verified"] === true,
    targetVerified: values["target-verified"] === true,
  }),
};

function readRolloutArtifact(
  subcommand: string,
  target: string | undefined,
): object {
  if (!target) throw new Refusal("invalid-configuration");
  return {
    command: `rollout-${subcommand}`,
    artifact: JSON.parse(readFileSync(target, "utf8")),
  };
}

function rolloutMessage(
  values: Values,
  [subcommand, target]: string[],
): object {
  const build = subcommand ? rolloutCommandBuilders[subcommand] : undefined;
  if (!build) throw new Refusal("invalid-configuration");
  return build(values, target);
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
  {
    readonly takes: number | readonly [number, number];
    message(values: Values, named: string[]): object;
  }
> = {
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
  dispatch: {
    takes: 1,
    message: (_values, [issue]) => ({ command: "dispatch", issue }),
  },
  "resolve-effect": {
    takes: [0, 1],
    message: (values, [reservationId]) => ({
      command: "resolve-effect",
      reservationId,
      applied: values.applied,
      notApplied: values["not-applied"],
      mergeContradiction: values["merge-contradiction"],
      checked: values.checked,
      sender: values.sender,
      destination: values.destination,
    }),
  },
  rollout: {
    takes: [1, 2],
    message: rolloutMessage,
  },
};

/** The message one command line stands for. */
function commandMessage(command: Command, args: string[]): object {
  const { values, positionals } = readArguments(args);
  const { takes, message } = messages[command];
  const [least, most] = typeof takes === "number" ? [takes, takes] : takes;
  if (positionals.length < least || positionals.length > most)
    throw new Refusal("invalid-configuration");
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

/** Text for a terminal. Another machine chose some of the names in it, so every
 * character that could steer or disguise what the terminal shows is escaped. */
const printable = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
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
    if (answer.ok) return console.log(printable(JSON.stringify(answer.value)));
    console.error(printable(`${answer.code}: ${answer.reason}`));
  } catch (error) {
    console.error(diagnostic(error));
  }
  process.exitCode = 1;
}
