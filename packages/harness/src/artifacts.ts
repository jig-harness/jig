// Scope: the files an agent hands over. The harness reads each one itself,
// from a regular file of its own in the output directory, and computes its
// digest and size from those bytes; structured files must fit their closed
// schema, and a kind the order has no use for is refused.
import {
  workerFileProblem,
  workerFileSchemas,
} from "@jig/protocol/worker-file-schemas";
import { swallow } from "../../../plugin/shared/errors.ts";
import { digestOf } from "./digest.ts";
import { fileBelow, removeAttemptDirectory } from "./paths.ts";
import {
  errorName,
  malformedHandIn,
  ok,
  type Outcome,
  refuse,
} from "./refusal.ts";
import {
  type ArtifactKind,
  type ListedArtifact,
  RESULT_FILE,
} from "./result.ts";

/** A file as the reply names it. */
export interface ArtifactRef extends ListedArtifact {
  readonly digest: string;
  readonly sizeBytes: number;
}

/** How many files of each kind an order's proposal carries; a kind not named is refused. */
export type ArtifactRules = Readonly<
  Partial<Record<ArtifactKind, "one" | "at most one" | "any">>
>;

/** The closed schemas of the structured kinds. */
export type ContentChecks = Readonly<
  Partial<Record<ArtifactKind, (value: unknown) => boolean>>
>;

export interface Collected {
  readonly refs: readonly ArtifactRef[];
  /** The structured files' contents, with their kind. */
  readonly contents: readonly {
    readonly kind: ArtifactKind;
    readonly value: unknown;
  }[];
}

export const ARTIFACT_BYTES = 64 << 20;
const STRUCTURED_BYTES = 16 << 20;

const unusable = (problem: string) =>
  malformedHandIn(`the agent's files: ${problem}`);

/** Why the listed kinds and names are not the order's. */
function listProblem(
  listed: readonly ListedArtifact[],
  rules: ArtifactRules,
): string | undefined {
  const foreign = listed.find((a) => rules[a.kind] === undefined);
  if (foreign !== undefined) return `this order takes no ${foreign.kind}`;
  if (
    listed.some(({ relativePath }) =>
      relativePath.split("/").some((part) => part === "" || part === "."),
    )
  )
    return "a path is not a canonical relative name";
  if (
    new Set(listed.map((a) => a.artifactId)).size !== listed.length ||
    new Set(listed.map((a) => a.relativePath)).size !== listed.length ||
    listed.some((a) => a.relativePath === RESULT_FILE)
  )
    return "a name is used twice";
  for (const [kind, rule] of Object.entries(rules)) {
    const count = listed.filter((a) => a.kind === kind).length;
    if (
      (rule === "one" && count !== 1) ||
      (rule === "at most one" && count > 1)
    )
      return `this order takes ${rule} ${kind}, not ${count}`;
  }
  return undefined;
}

/** The JSON a structured file holds when it fits its schema, or why it is of no use. */
function contentOf(
  bytes: Buffer,
  holds: (value: unknown) => boolean,
  kind: ArtifactKind,
): { readonly value: unknown } | { readonly problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    return { problem: `is not JSON in UTF-8 (${errorName(error)})` };
  }
  if (holds(value)) return { value };
  const problem = Object.hasOwn(workerFileSchemas, kind)
    ? workerFileProblem(kind as keyof typeof workerFileSchemas, value)
    : "does not fit its schema";
  return { problem };
}

/** A sign-in's value, or the shape of one where the harness never sees the value. */
export type Secret = string | RegExp;

/**
 * Every string a JSON file holds, as its readers decode it: an empty list
 * when it is no JSON, and undefined when it is JSON too deep to read, which
 * counts as holding a sign-in.
 */
function decodedStrings(bytes: Buffer): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.JSONC.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    swallow(
      errorName(error),
      "a file that is no JSON has no escapes to decode",
    );
    return [];
  }
  try {
    return stringsOf(parsed);
  } catch (error) {
    swallow(
      error,
      "a file that cannot be read to its end counts as holding a sign-in",
    );
    return undefined;
  }
}

/** Every string and key in a parsed JSON value, without recursion. */
function stringsOf(parsed: unknown): string[] {
  const found: string[] = [];
  const left: unknown[] = [parsed];
  while (left.length > 0) {
    const value = left.pop();
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) for (const item of value) left.push(item);
    else if (typeof value === "object" && value !== null)
      for (const [key, item] of Object.entries(value)) left.push(key, item);
  }
  return found;
}

/** Discards the attempt's output when any file examined holds the agent's sign-in, written plainly or with JSON escapes. */
export function isDiscarded(
  outputDir: string,
  bytes: Buffer,
  secrets: readonly Secret[],
): boolean {
  const raw = bytes.toString("latin1");
  const strings = decodedStrings(bytes);
  const decoded = strings?.join("\n") ?? "";
  const isHeld =
    (strings === undefined && secrets.length > 0) ||
    secrets.some((secret) =>
      typeof secret === "string"
        ? bytes.includes(secret) || decoded.includes(secret)
        : secret.test(raw) || secret.test(decoded),
    );
  if (isHeld) removeAttemptDirectory(outputDir);
  return isHeld;
}

export function collectArtifacts(
  outputDir: string,
  listed: readonly ListedArtifact[],
  rules: ArtifactRules,
  checks: ContentChecks,
  /** Values, or shapes of values, no file may hold. */
  secrets: readonly Secret[],
): Outcome<Collected> {
  const problem = listProblem(listed, rules);
  if (problem !== undefined) return unusable(problem);
  const refs: ArtifactRef[] = [];
  const contents: { kind: ArtifactKind; value: unknown }[] = [];
  for (const artifact of listed) {
    const { kind, relativePath } = artifact;
    const holds = checks[kind];
    const bytes = fileBelow(outputDir, relativePath, `the ${kind} file`, {
      most: holds === undefined ? ARTIFACT_BYTES : STRUCTURED_BYTES,
    });
    if (!bytes.ok) return unusable(bytes.reason);
    if (isDiscarded(outputDir, bytes.value, secrets))
      return refuse(
        "internal-defect",
        `the agent's files: the ${kind} file held the agent's sign-in`,
      );
    if (holds !== undefined) {
      const content = contentOf(bytes.value, holds, kind);
      if ("problem" in content)
        return unusable(`the ${kind} file ${content.problem}`);
      contents.push({ kind, value: content.value });
    }
    refs.push({
      ...artifact,
      digest: digestOf(bytes.value),
      sizeBytes: bytes.value.length,
    });
  }
  return ok({ refs, contents });
}
