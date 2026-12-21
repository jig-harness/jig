// Scope: a repository's priorities record as an answer carries it, read from its
// managed base inside a request that is sent anyway.
import { object } from "../server/wire.ts";
import type { answerErrors } from "./graphql.ts";
import type { Json } from "./values.ts";

export const PRIORITIES_RECORD =
  "prioritiesRecord: object(expression: $priorities) { ... on Blob { text isTruncated } }";
const PATH = ".config/priorities.yaml";
const MAX_CHARACTERS = 256_000;

export const prioritiesRef = (baseBranch: string | undefined) =>
  `${baseBranch === undefined ? "HEAD" : `refs/heads/${baseBranch}`}:${PATH}`;

/** The record's text, nothing when the repository has none, or why it could
 * not be read. */
export type PrioritiesFile =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unread"; readonly why: string };

export const prioritiesRecordError = ({
  path,
}: ReturnType<typeof answerErrors>[number]) =>
  path[0] === "repository" && path[1] === "prioritiesRecord";

/** Undefined when the answer says nothing about the file. */
export function prioritiesFile(
  repository: Json,
  errors: ReturnType<typeof answerErrors>,
): PrioritiesFile | undefined {
  if (errors.some(prioritiesRecordError))
    return { kind: "unread", why: `GitHub did not return ${PATH}` };
  const found = repository.prioritiesRecord;
  if (found === undefined) return undefined;
  if (found === null) return { kind: "missing" };
  const { text, isTruncated } = object(found) ?? {};
  return typeof text === "string" &&
    isTruncated === false &&
    text.length <= MAX_CHARACTERS
    ? { kind: "text", text }
    : { kind: "unread", why: `${PATH} is not a text file of a usable size` };
}
