// Scope: the host's enrollment commands. Results go to standard output as one
// JSON line each, and a refusal goes to standard error as `code: reason`.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isHostScope } from "@jig/protocol/contract";
import { measureProgram } from "@jig/protocol/package-digest";
import {
  EnrollmentFailure,
  HubRefusal,
} from "@jig/protocol/enrollment-failure";
import { type HostClock, hubOrigin } from "@jig/protocol/hub-client";
import { joinHub, type JoinRequest } from "./join.ts";
import { hostLifecycle } from "./lifecycle.ts";
import {
  defaultStateDirectory,
  type EnrollmentState,
  openEnrollmentState,
} from "./state.ts";

const COMMANDS = ["join", "status", "restart", "rotate", "leave"] as const;
type Command = (typeof COMMANDS)[number];

export const isEnrollment = (command: string | undefined): command is Command =>
  COMMANDS.some((name) => name === command);

const invalid = (what: string, cause?: unknown) =>
  new EnrollmentFailure("invalid-arguments", what, cause);

const options = {
  instance: { type: "string" },
  state: { type: "string" },
  hub: { type: "string" },
  fingerprint: { type: "string" },
  scope: { type: "string" },
  label: { type: "string" },
  role: { type: "string" },
  kind: { type: "string" },
  slots: { type: "string" },
  decommission: { type: "boolean" },
} as const;

function readArguments(args: string[]) {
  try {
    return parseArgs({ args, options }).values;
  } catch (error) {
    throw invalid("Unknown or incomplete option", error);
  }
}

type Values = ReturnType<typeof readArguments>;

function readScope(file: string | undefined) {
  if (!file) throw invalid("Name a JSON file with the scope to ask for");
  let scope: unknown;
  try {
    scope = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid("The scope file cannot be read", error);
  }
  if (!isHostScope(scope)) throw invalid("The scope file is not a host scope");
  return scope;
}

function choice<T extends string>(
  name: string,
  value: string,
  choices: readonly T[],
): T {
  const chosen = choices.find((known) => known === value);
  if (!chosen) throw invalid(`The ${name} is ${choices.join(" or ")}`);
  return chosen;
}

function slots(value: string): number {
  if (!/^[0-9]{1,3}$/.test(value) || Number(value) > 200)
    throw invalid("The slots are a number from 0 to 200");
  return Number(value);
}

export function settleJoinLabel(label: string | undefined): string {
  if (label !== undefined) {
    if (label.length > 128)
      throw invalid("The label has at most 128 characters");
    return label.trim() || " ";
  }
  const machine = hostname().trim();
  return machine && machine.length <= 128 ? machine : " ";
}

function joinRequest(values: Values): JoinRequest {
  const { role = "dispatcher", kind = "personal" } = values;
  return {
    role: choice("role", role, ["dispatcher", "integration"]),
    hostKind: choice("kind", kind, ["personal", "shared"]),
    totalSlots: slots(values.slots ?? "1"),
    label: settleJoinLabel(values.label),
    scope: readScope(values.scope),
  };
}

function hubPin(values: Values, instanceId: string) {
  const hubUrl = hubOrigin(values.hub ?? "");
  const hubKeyFingerprint = values.fingerprint ?? "";
  if (!hubUrl)
    throw invalid("The hub is an HTTPS origin, or HTTP on this machine");
  if (!/^sha256:[0-9a-f]{64}$/.test(hubKeyFingerprint))
    throw invalid("The fingerprint is the hub's key fingerprint, sha256:<hex>");
  return { hubUrl, instanceId, hubKeyFingerprint };
}

const clock: HostClock = {
  now: () => Temporal.Now.instant().epochMilliseconds,
  sleep,
};

const print = (value: unknown) => console.log(JSON.stringify(value));

async function join(values: Values, instance: string, state: EnrollmentState) {
  const { hostId, grantRevision, grantExpiresAtMs, scope } = await joinHub(
    hubPin(values, instance),
    joinRequest(values),
    state,
    print,
    clock,
  );
  return { hostId, grantRevision, grantExpiresAtMs, scope };
}

function instanceIn({ instance = "" }: Values): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(instance))
    throw invalid("The instance is the hub's instance ID");
  return instance;
}

async function perform(command: Command, values: Values) {
  const instance = instanceIn(values);
  const directory = values.state ?? defaultStateDirectory();
  const state = openEnrollmentState(directory, instance);
  if (command === "join") return await join(values, instance, state);
  const host = hostLifecycle(state, measureProgram(import.meta.dir), clock);
  if (command !== "leave") return await host[command]();
  return await host.leave(
    values.decommission ? "decommission" : "operator-leave",
  );
}

export async function enroll(command: Command, args: string[]) {
  try {
    print(await perform(command, readArguments(args)));
  } catch (error) {
    console.error(
      error instanceof EnrollmentFailure || error instanceof HubRefusal
        ? `${error.code}: ${error.message}`
        : "internal-defect: The command could not finish",
    );
    process.exitCode = 1;
  }
}
