// Scope: the GraphQL documents of the GitHub registry adapter. Each has a
// name, which the cost ledger records it by. Every read names the repository
// with the stable IDs that prove which one it is, and follows no rename.

/** A named read of the registry repository: its identity, and `selection`. */
function registryQuery(name: string, parameters = "", selection = ""): string {
  return `query ${name}($owner: String!, $name: String!${parameters}) {
  repository(owner: $owner, name: $name, followRenames: false) {
    id
    databaseId
    owner {
      ... on Organization { databaseId }
      ... on User { databaseId }
    }
    ${selection}
  }
}`;
}

export const IDENTITY = registryQuery("JigRegistryIdentity");

export const REF = registryQuery(
  "JigRegistryRef",
  ", $ref: String!",
  "ref(qualifiedName: $ref) { target { __typename oid } }",
);

export const COMMIT_TREE = registryQuery(
  "JigRegistryTree",
  ", $oid: GitObjectID!",
  "object(oid: $oid) { ... on Commit { tree { oid } } }",
);

/** A commit and the 99 before it, each with its parents: as many as one page holds. */
export const HISTORY = registryQuery(
  "JigRegistryHistory",
  ", $oid: GitObjectID!",
  `object(oid: $oid) {
      ... on Commit {
        history(first: 100) {
          nodes { oid parents(first: 2) { totalCount nodes { oid } } }
        }
      }
    }`,
);

/** The commits one query asks for. Asked for 100 at once, GitHub took 2 to 3 seconds; asked for 25, less than one, so queries of 25 run side by side. */
export const COMMITS_PER_QUERY = 25;

/** How much of a file a query asks for: its text, or only the ID of its content, which is the same in every commit that did not change it. */
export type FilePart = "text" | "id";

const TEXT = "text isBinary isTruncated byteSize";

/**
 * Commits `c0`… and files `f0`…, each file asked for as `<commit>:<path>`.
 * GitHub answers null both for a file that is absent and for one in a commit
 * it does not have, so the commits are asked for beside their files.
 */
export function filesDocument(
  commits: number,
  files: readonly FilePart[],
): string {
  const parameters = [
    ...Array.from({ length: commits }, (_, i) => `, $c${i}: GitObjectID!`),
    ...files.map((_, i) => `, $f${i}: String!`),
  ];
  const selection = [
    ...Array.from(
      { length: commits },
      (_, i) => `c${i}: object(oid: $c${i}) { __typename oid }`,
    ),
    ...files.map(
      (part, i) =>
        `f${i}: object(expression: $f${i}) { __typename ... on Blob { ${part === "id" ? "oid" : TEXT} } }`,
    ),
  ];
  return registryQuery(
    "JigRegistryFiles",
    parameters.join(""),
    selection.join("\n    "),
  );
}

export const BLOB = registryQuery(
  "JigRegistryBlob",
  ", $oid: GitObjectID!",
  `object(oid: $oid) { __typename ... on Blob { ${TEXT} } }`,
);

/** Reads a page of subject blobs by the IDs in their validated tree listing. */
export function subjectBlobsDocument(count: number): string {
  const aliases = Array.from({ length: count }, (_, i) => `b${i}`);
  return registryQuery(
    "JigRegistrySubjectBlobs",
    aliases.map((alias) => `, $${alias}: GitObjectID!`).join(""),
    aliases
      .map(
        (alias) =>
          `${alias}: object(oid: $${alias}) { __typename ... on Blob { oid ${TEXT} } }`,
      )
      .join("\n"),
  );
}

/** Commits `c0`…, each with the entries of its root and, as `d0_0`…, of each of the `directories`. */
export function listingsDocument(
  commits: number,
  directories: readonly string[],
): string {
  const entries = "entries { name type mode }";
  const directoryEntries = "entries { name type mode oid }";
  const each = Array.from({ length: commits }, (_, i) => i);
  return registryQuery(
    "JigRegistryListings",
    each
      .flatMap((i) => [
        `, $c${i}: GitObjectID!`,
        ...directories.map((_, at) => `, $d${i}_${at}: String!`),
      ])
      .join(""),
    each
      .flatMap((i) => [
        `c${i}: object(oid: $c${i}) { ... on Commit { oid tree { ${entries} } } }`,
        ...directories.map(
          (_, at) =>
            `d${i}_${at}: object(expression: $d${i}_${at}) { ... on Tree { ${directoryEntries} } }`,
        ),
      ])
      .join("\n    "),
  );
}

/** How many commits each of two commits has before it, itself included. */
export const COMMIT_COUNTS = registryQuery(
  "JigRegistryCounts",
  ", $older: GitObjectID!, $newer: GitObjectID!",
  `older: object(oid: $older) { ... on Commit { history(first: 1) { totalCount } } }
    newer: object(oid: $newer) { ... on Commit { history(first: 1) { totalCount } } }`,
);

/** The commit that `$expression` names, such as `<commit>~<count>`. */
export const COMMIT_AT = registryQuery(
  "JigRegistryCommitAt",
  ", $expression: String!",
  "object(expression: $expression) { __typename oid }",
);

/**
 * What tells a file that is absent from a submodule, for which GitHub answers
 * null as well: the commit's own entries, those of the file's directory, and
 * how many commits up to this one ever touched the path.
 */
export const ABSENCE = registryQuery(
  "JigRegistryAbsence",
  ", $oid: GitObjectID!, $path: String!, $directory: String!",
  `object(oid: $oid) {
      ... on Commit {
        tree { entries { name } }
        history(first: 1, path: $path) { totalCount }
      }
    }
    directory: object(expression: $directory) {
      ... on Tree { entries { name } }
    }`,
);

/** Moves refs, each only while it still points at its `beforeOid`. */
export const UPDATE_REFS = `mutation JigRegistryUpdate($input: UpdateRefsInput!) {
  updateRefs(input: $input) { clientMutationId }
}`;
