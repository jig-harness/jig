// Scope: the command line of a rolling upgrade: what `rollout` sends to the
// running Hub, and `sign-release`, which signs a release file with a key that
// the Hub never sees.
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  FRESHNESS_SCHEMA,
  RELEASE_MANIFEST_SCHEMA,
  REVOCATION_SCHEMA,
  SIGNED_FRESHNESS,
  SIGNED_MANIFEST,
  SIGNED_REVOCATION,
  SIGNED_TRANSITION,
  signBody,
  TRANSITION_SCHEMA,
} from "@jig/protocol/rolling-upgrade";
import { checked, diagnostic, Refusal } from "./failure.ts";
import { readSecretFile } from "./secret-file.ts";

export const ROLLOUT_OPTIONS = {
  "max-unavailable": { type: "string", default: "1" },
  "announced-pause": { type: "boolean" },
  leave: { type: "string", multiple: true },
} as const;

interface RolloutValues {
  readonly hours: string;
  readonly "max-unavailable": string;
  readonly "announced-pause"?: boolean;
  readonly leave?: readonly string[];
}

/** How many keys the objects in a value have, all of them together. */
const keysIn = (value: unknown): number =>
  typeof value === "object" && value !== null
    ? Object.values(value).reduce<number>(
        (sum, inner) => sum + keysIn(inner),
        Array.isArray(value) ? 0 : Object.keys(value).length,
      )
    : 0;

/** A release file as its bytes say it. JSON.parse keeps the last of two equal
 * keys, so a person could read another value than the one that is signed. No
 * refusal repeats the text, which may be a key named by mistake. */
function readReleaseFile(file: string): unknown {
  const wrong = (problem: string) =>
    new Refusal("invalid-configuration", undefined, `${file} ${problem}`);
  let text: string;
  let value: unknown;
  try {
    text = readFileSync(file, "utf8");
    value = JSON.parse(text);
  } catch {
    throw wrong("is not readable JSON");
  }
  // Outside of its strings, JSON has one colon for each key.
  const colons = text.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length - 1;
  if (colons !== keysIn(value)) throw wrong("has a key twice");
  return value;
}

/** How many names each action takes, and the fields it sends. */
const actions: Readonly<
  Record<
    string,
    {
      readonly takes: readonly [number, number];
      fields?(values: RolloutValues, named: readonly string[]): object;
    }
  >
> = {
  status: { takes: [0, 0] },
  log: { takes: [0, 0] },
  add: {
    takes: [1, 64],
    fields: (_values, files) => ({
      files: files.map(readReleaseFile),
    }),
  },
  start: {
    takes: [1, 1],
    fields: (values, [transitionId]) => ({
      transitionId,
      hours: Number(values.hours),
      maxUnavailable: Number(values["max-unavailable"]),
    }),
  },
  reserve: {
    takes: [2, 200],
    fields: (values, [step, ...hosts]) => ({
      step,
      hosts,
      announcedPause: values["announced-pause"],
    }),
  },
  "prepare-hub": { takes: [1, 1], fields: (_values, [step]) => ({ step }) },
  "abort-hub": { takes: [0, 0] },
  pause: { takes: [1, 1], fields: (_values, [because]) => ({ because }) },
  resume: {
    takes: [1, 1],
    fields: (values, [because]) => ({ because, hours: Number(values.hours) }),
  },
  "release-host": {
    takes: [1, 1],
    fields: (_values, [hostId]) => ({ hostId }),
  },
  finish: {
    takes: [0, 0],
    fields: (values) => ({ leave: values.leave ?? [] }),
  },
};

export function rolloutMessage(
  values: RolloutValues,
  [action = "", ...named]: readonly string[],
): object {
  const known = Object.hasOwn(actions, action) ? actions[action] : undefined;
  const [least, most] = known?.takes ?? [0, -1];
  if (!known || named.length < least || named.length > most)
    throw new Refusal(
      "invalid-configuration",
      undefined,
      `rollout takes one of ${Object.keys(actions).join(", ")}`,
    );
  return { command: "rollout", action, ...known.fields?.(values, named) };
}

/** The four signed files by the name of what they hold. */
const FILES = {
  manifest: { schema: RELEASE_MANIFEST_SCHEMA, read: SIGNED_MANIFEST },
  transition: { schema: TRANSITION_SCHEMA, read: SIGNED_TRANSITION },
  revocation: { schema: REVOCATION_SCHEMA, read: SIGNED_REVOCATION },
  freshness: { schema: FRESHNESS_SCHEMA, read: SIGNED_FRESHNESS },
} as const;

const isKind = (kind: string | undefined): kind is keyof typeof FILES =>
  kind !== undefined && Object.hasOwn(FILES, kind);

/** Sign the body in a file and print the signed file. */
export function signRelease(args: readonly string[]) {
  try {
    const [kind, bodyFile, keyFile] = args;
    if (!isKind(kind) || !bodyFile || !keyFile || args.length !== 3)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        `expected sign-release <${Object.keys(FILES).join("|")}> <body file> <key file>`,
      );
    const { schema, read } = FILES[kind];
    const file = checked("invalid-configuration", () => {
      const body: unknown = readReleaseFile(bodyFile);
      const key = createPrivateKey(readSecretFile(keyFile));
      return { schema, [kind]: body, signature: signBody(schema, body, key) };
    });
    const valid = read(file, kind);
    if (!valid.ok)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        `the body is not valid at ${valid.at}`,
      );
    console.log(JSON.stringify(file));
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
