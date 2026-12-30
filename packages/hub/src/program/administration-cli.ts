// Scope: the administrator's commands on the server: approve a join, look at
// hosts and viewers, change their grants, issue a viewer token, revoke any of
// them (OP-ID-03, OP-ID-09 and OP-ID-13), say what a team is, bind a source,
// give one back or take it again (OP-ID-11), offer an issue, take over a pull
// request, set the owner's priorities, decide an unsettled effect
// (OP-EFF-04), and show or remove a control request's reason text. The running
// Hub makes each decision.
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { administrationSocket } from "./administration-channel.ts";
import { type Answer, carryOver } from "./carry-over.ts";
import { type readAdministration, readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { printable } from "./finding.ts";
import { type GiveBack, waitingLine } from "./give-back.ts";
import { askForToken } from "./narrow-token.ts";
import type { CarryOver } from "./registry-moves.ts";
import { ROLLOUT_OPTIONS, rolloutMessage } from "./rollout-cli.ts";

const COMMANDS = [
  "joins",
  "approve",
  "hosts",
  "grant",
  "rename-host",
  "revoke",
  "viewers",
  "exports",
  "allow",
  "token",
  "team",
  "dispatch",
  "take-over",
  "priorities",
  "resolve-effect",
  "bind-source",
  "give-back",
  "take-back",
  "rollout",
  "model-performance",
  "reviewer-health",
  "releases",
  "reason",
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
      group: { type: "string", multiple: true },
      machine: { type: "string", multiple: true },
      issue: { type: "string" },
      file: { type: "string" },
      weights: { type: "string" },
      remove: { type: "boolean" },
      label: { type: "string", default: "administrator" },
      hours: { type: "string", default: "24" },
      capability: { type: "string", multiple: true },
      repository: { type: "string", multiple: true },
      applied: { type: "string" },
      "not-applied": { type: "boolean" },
      "merge-contradiction": { type: "boolean" },
      checked: { type: "string" },
      sender: { type: "string" },
      destination: { type: "string" },
      "registry-token": { type: "string" },
      "without-outside-check": { type: "boolean" },
      stop: { type: "boolean" },
      "other-stopped": { type: "boolean" },
      // The answer is JSON in any case.
      json: { type: "boolean" },
      ...ROLLOUT_OPTIONS,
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
  {
    readonly takes: number | readonly [number, number];
    message(values: Values, named: string[]): object;
  }
> = {
  joins: { takes: 0, message: () => ({ command: "joins" }) },
  hosts: { takes: 0, message: () => ({ command: "hosts" }) },
  "reviewer-health": {
    takes: 0,
    message: () => ({ command: "reviewer-health" }),
  },
  "model-performance": {
    takes: 0,
    message: () => ({ command: "model-performance" }),
  },
  releases: {
    takes: 1,
    message: (_values, [repository]) => ({ command: "releases", repository }),
  },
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
  "rename-host": {
    takes: 2,
    message: (_values, [hostId, label]) => ({
      command: "rename-host",
      hostId,
      label,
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
  exports: { takes: 0, message: () => ({ command: "exports" }) },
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
      capabilities: values.capability,
      repositories: values.repository,
    }),
  },
  team: {
    takes: [1, 2],
    message({ group = [], machine = [] }, [verb = "", team]) {
      if (
        !["list", "set", "remove"].includes(verb) ||
        (verb === "list") !== (team === undefined)
      )
        throw new Refusal(
          "invalid-configuration",
          undefined,
          "expected team <configuration> list, or set or remove with the name of a team",
        );
      return {
        command: `team-${verb}`,
        team,
        ...(verb === "set" ? { groups: group, machines: machine } : {}),
      };
    },
  },
  dispatch: {
    takes: 1,
    message: (_values, [issue]) => ({ command: "dispatch", issue }),
  },
  "take-over": {
    takes: 1,
    message: ({ issue }, [pull]) => ({ command: "take-over", pull, issue }),
  },
  priorities: {
    takes: 0,
    message: ({ file, weights, remove }) => ({
      command: "priorities",
      ...(file ? { record: readFileSync(file, "utf8") } : {}),
      ...(weights ? { weights: readFileSync(weights, "utf8") } : {}),
      remove,
    }),
  },
  "bind-source": {
    takes: [1, 3],
    message(values, [verb = "", target, repository]) {
      if ((verb === "list") !== (target === undefined))
        throw new Refusal(
          "invalid-configuration",
          undefined,
          "expected bind-source <configuration> list, or bind or remove with a repository or team, or confirm, to-registry or from-registry with an owner",
        );
      if ((verb === "to-registry") !== (values["registry-token"] !== undefined))
        throw new Refusal(
          "invalid-configuration",
          undefined,
          "to-registry, and no other command, needs --registry-token with a token that may write to the registry",
        );
      if (repository !== undefined && verb !== "bind")
        throw new Refusal(
          "invalid-configuration",
          undefined,
          "bind, and no other command, takes a repository after the team",
        );
      return {
        command: `bind-source-${verb}`,
        target,
        ...(repository === undefined ? {} : { repository }),
        withoutOutsideCheck: values["without-outside-check"],
      };
    },
  },
  "give-back": {
    takes: 1,
    message: ({ stop }, [target]) => ({ command: "give-back", target, stop }),
  },
  "take-back": {
    takes: 1,
    message: (values, [target]) => ({
      command: "take-back",
      target,
      otherStopped: values["other-stopped"],
    }),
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
  rollout: { takes: [1, 201], message: rolloutMessage },
  reason: {
    takes: 2,
    message: (_values, [action, requestId]) => ({
      command: `reason-${action}`,
      requestId,
    }),
  },
};

/** The message one command line stands for. */
function commandMessage(command: Command, args: string[]) {
  const { values, positionals } = readArguments(args);
  const { takes, message } = messages[command];
  const [least, most] = typeof takes === "number" ? [takes, takes] : takes;
  if (positionals.length < least || positionals.length > most)
    throw new Refusal("invalid-configuration");
  return {
    message: message(values, positionals),
    tokenFile: values["registry-token"],
  };
}

async function ask(databasePath: string, message: object, answerMs: number) {
  let answer: unknown;
  try {
    const response = await fetch("http://administration/", {
      unix: administrationSocket(databasePath),
      method: "POST",
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(answerMs),
    });
    answer = await response.json();
  } catch (cause) {
    throw new Refusal("hub-unreachable", cause);
  }
  return answer as Answer;
}

/** Ask the Hub of this configuration. Only its own operator can. */
export const askHub = (
  { storage }: ReturnType<typeof readAdministration>,
  message: object,
  answerMs = ANSWER_MS,
) =>
  ask(
    storage.databasePath,
    {
      ...message,
      instanceId: storage.instance.instanceId,
      actor: userInfo().username,
    },
    answerMs,
  );

/** How often a give-back that waits is asked for again. */
const GIVE_BACK_LOOK_MS = 2_000;

/** Ask until the repository is given back, and say what it waits for whenever
 * that changes. Only the first question may begin a give-back: the others name
 * it, so one that was called off meanwhile stays so. Whoever interrupts this runs
 * the command again to go on. */
async function untilGivenBack(
  send: (watched: Pick<GiveBack, "handoff">) => Promise<Answer>,
): Promise<Answer> {
  let handoff: number | undefined;
  let said = "";
  let hasChanged = false;
  for (;;) {
    const answer = await send(handoff === undefined ? {} : { handoff });
    if (!answer.ok) return answer;
    const value = answer.value as GiveBack;
    handoff = value.handoff;
    hasChanged ||= value.changed;
    if (value.state !== "giving-back")
      return { ...answer, value: { ...value, changed: hasChanged } };
    const line = waitingLine(value);
    if (line !== said) console.error(printable(line));
    said = line;
    await Bun.sleep(GIVE_BACK_LOOK_MS);
  }
}

/** What the Hub of this configuration answers one command. */
async function answerTo(command: Command, args: string[]): Promise<Answer> {
  const [file, ...rest] = args;
  if (!file) throw new Refusal("invalid-configuration");
  const { storage, sources } = checked("invalid-configuration", () =>
    readConfig(file, "provision"),
  );
  const { message, tokenFile } = checked("invalid-configuration", () =>
    commandMessage(command, rest),
  );
  if (command === "token")
    return await askForToken((asked) => askHub({ storage }, asked), message);
  const send = () => askHub({ storage }, message);
  if (command === "give-back")
    return await untilGivenBack((watched) =>
      askHub({ storage }, { ...message, ...watched }),
    );
  if (!tokenFile || !sources) return await send();
  return await carryOver(sources, tokenFile, async () => {
    const said = await send();
    return said.ok ? { ...said, value: said.value as CarryOver } : said;
  });
}

/** Run one command against the Hub of this configuration and print its answer. */
export async function administer(command: Command, args: string[]) {
  try {
    const answer = await answerTo(command, args);
    if (answer.ok) return console.log(printable(JSON.stringify(answer.value)));
    console.error(printable(`${answer.code}: ${answer.reason}`));
  } catch (error) {
    console.error(diagnostic(error));
  }
  process.exitCode = 1;
}
