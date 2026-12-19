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

/**
 * Commits `c0`… and files `f0`…, each file asked for as `<commit>:<path>`.
 * GitHub answers null both for a file that is absent and for one in a commit
 * it does not have, so the commits are asked for beside their files.
 */
export function filesDocument(commits: number, files: number): string {
  const parameters = [
    ...Array.from({ length: commits }, (_, i) => `, $c${i}: GitObjectID!`),
    ...Array.from({ length: files }, (_, i) => `, $f${i}: String!`),
  ];
  const selection = [
    ...Array.from(
      { length: commits },
      (_, i) => `c${i}: object(oid: $c${i}) { __typename oid }`,
    ),
    ...Array.from(
      { length: files },
      (_, i) =>
        `f${i}: object(expression: $f${i}) { __typename ... on Blob { text isBinary isTruncated byteSize } }`,
    ),
  ];
  return registryQuery(
    "JigRegistryFiles",
    parameters.join(""),
    selection.join("\n    "),
  );
}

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
