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

const prioritiesRecordError = ({
  path,
}: ReturnType<typeof answerErrors>[number]) =>
  path[0] === "repository" && path[1] === "prioritiesRecord";

type AnswerErrors = ReturnType<typeof answerErrors>;

/** Keeps the record that an answer carries and answers its other errors. */
export type KeepPriorities = (
  repository: Json,
  errors: AnswerErrors,
  read: { readonly startedAtMs: number },
) => AnswerErrors;

/** The record that the latest started read carried, per repository: a read
 * that finishes late does not replace what a later one kept. */
export function createPrioritiesCache() {
  const last = new Map<
    string,
    { readonly file: PrioritiesFile; readonly atMs: number }
  >();
  return {
    keep:
      (key: string): KeepPriorities =>
      (repository, errors, { startedAtMs }) => {
        const file = prioritiesFile(repository, errors);
        const kept = last.get(key);
        if (file && !(kept && kept.atMs > startedAtMs))
          last.set(key, { file, atMs: startedAtMs });
        return errors.filter((error) => !prioritiesRecordError(error));
      },
    get: (key: string) => last.get(key)?.file,
  };
}

/** Undefined when the answer says nothing about the file. */
function prioritiesFile(
  repository: Json,
  errors: AnswerErrors,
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
