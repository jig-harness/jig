/**
 * Several GitHub issues per request, each under its own alias. An issue the
 * answer does not hold is left out, for the caller to read on its own: that
 * read tells a missing issue from a repository the token cannot see.
 */
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import type { TrackerEpicReads } from "../../../../../../plugin/shared/tracker/epic-port.ts";
import type { FacetReadOptions } from "../../../../../../plugin/shared/tracker/port.ts";
import {
  readSignal,
  refuseStopped,
} from "../../../../../../plugin/shared/tracker/facets/bounds.ts";
import {
  keyOf,
  repoOf,
} from "../../../../../../plugin/shared/tracker/github/refs.ts";
import { batch } from "../../outbound/batch.ts";
import type { Client } from "./client.ts";
import { onePage, PAGE, record, str } from "./read.ts";
import { GitHubApiError } from "./transport.ts";

/** Epics per request: each holds at most a page of child references. */
const OUTLINE_BATCH = 20;

const OUTLINE = `body subIssues(first: ${PAGE}) {
  pageInfo { hasNextPage } nodes { number repository { nameWithOwner } }
}`;

/** The nodes of `keys` read with `selection`, `cap` a request, by the key asked for. */
export async function issueNodes(
  client: Client,
  keys: ReadonlyArray<string>,
  read: { name: string; selection: string; cap: number },
  signal?: AbortSignal,
): Promise<Map<string, Record<string, unknown>>> {
  const found = await batch(keys, read.cap, async (chunk) => {
    refuseStopped(signal);
    const variables: Record<string, unknown> = {};
    const declared: string[] = [];
    const selected = chunk.map((key, i) => {
      const ref = client.ref(key);
      declared.push(
        `$owner${i}: String!, $name${i}: String!, $number${i}: Int!`,
      );
      variables[`owner${i}`] = ref.owner;
      variables[`name${i}`] = ref.name;
      variables[`number${i}`] = ref.number;
      return `i${i}: repository(owner: $owner${i}, name: $name${i}) { issue(number: $number${i}) { ${read.selection} } }`;
    });
    let answer: unknown;
    try {
      answer = await client.transport(
        `query ${read.name}(${declared.join(", ")}) {\n${selected.join("\n")}\n}`,
        variables,
        signal,
        true,
      );
    } catch (err) {
      // GitHub names a missing issue beside the ones it found.
      if (
        !(err instanceof GitHubApiError && err.notFound && isRecord(err.data))
      )
        throw err;
      answer = err.data;
    }
    const data = record(answer, "data");
    return chunk.flatMap((key, i): [string, Record<string, unknown>][] => {
      const repository = data[`i${i}`];
      return isRecord(repository) && isRecord(repository.issue)
        ? [[key, repository.issue]]
        : [];
    });
  });
  return new Map(found);
}

/** Whether a nested connection of a node was read to its end. */
export function whole(conn: unknown): boolean {
  return (
    isRecord(conn) &&
    isRecord(conn.pageInfo) &&
    conn.pageInfo.hasNextPage === false
  );
}

export function epicOutlines(
  client: Client,
): NonNullable<TrackerEpicReads["epicOutlines"]> {
  return async (keys, options?: FacetReadOptions) => {
    const signal = readSignal(options);
    refuseStopped(signal);
    const nodes = await issueNodes(
      client,
      keys,
      {
        name: "TrackerEpicOutlines",
        selection: OUTLINE,
        cap: OUTLINE_BATCH,
      },
      signal,
    );
    return new Map(
      [...nodes]
        .filter(([, raw]) => whole(raw.subIssues))
        .map(([key, raw]) => {
          const where = `${key}.subIssues`;
          const children = onePage(raw.subIssues, where).map((node) => {
            const child = record(node, where);
            const repository = record(child.repository, where);
            const repo = repoOf(str(repository.nameWithOwner, where));
            if (typeof child.number !== "number")
              throw new GitHubApiError(`${where}: a child without a number`);
            return keyOf({ ...repo, number: child.number }, client.home);
          });
          return [key, { description: str(raw.body, `${key}.body`), children }];
        }),
    );
  };
}
