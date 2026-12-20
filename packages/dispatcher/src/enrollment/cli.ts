// Scope: the host's enrollment commands. Results go to standard output as one
// JSON line each, and a refusal goes to standard error as `code: reason`.
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isHostScope } from "@jig/protocol/contract";
import { measureProgram } from "@jig/protocol/package-digest";
import { EnrollmentFailure, HubRefusal } from "./failure.ts";
import { type HostClock, hubOrigin } from "./hub-client.ts";
import { joinHub, type JoinRequest } from "./join.ts";
import { hostLifecycle } from "./lifecycle.ts";
import { defaultStateDirectory, openEnrollmentState } from "./state.ts";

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

function joinRequest(values: Values): JoinRequest {
  const { role = "dispatcher", kind = "personal" } = values;
  const totalSlots = Number(values.slots ?? 1);
  const label = values.label ?? hostname();
  if (role !== "dispatcher" && role !== "integration")
    throw invalid("The role is dispatcher or integration");
  if (kind !== "personal" && kind !== "shared")
    throw invalid("The kind is personal or shared");
  if (!Number.isInteger(totalSlots) || totalSlots < 0 || totalSlots > 200)
    throw invalid("The slots are a number from 0 to 200");
  if (!label || label.length > 128)
    throw invalid("The label has 1 to 128 characters");
  return {
    role,
    hostKind: kind,
    totalSlots,
    label,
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

async function perform(command: Command, values: Values) {
  const { instance = "" } = values;
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(instance) || instance.startsWith("."))
    throw invalid("The instance is the hub's instance ID");
  const state = openEnrollmentState(
    values.state ?? defaultStateDirectory(),
    instance,
  );
  if (command === "join") {
    const joined = await joinHub(
      hubPin(values, instance),
      joinRequest(values),
      state,
      print,
      clock,
    );
    const { hostId, grantRevision, grantExpiresAtMs, scope } = joined;
    return { hostId, grantRevision, grantExpiresAtMs, scope };
  }
  const host = hostLifecycle(state, measureProgram(import.meta.dir), clock);
  return command === "leave"
    ? await host.leave(values.decommission ? "decommission" : "operator-leave")
    : await host[command]();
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
