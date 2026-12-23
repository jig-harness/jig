// Scope: what the GitHub source-binding adapter makes of an answer that is
// missing, late, refused, partial or out of shape: the port's error for each
// failure class, and never an absent branch, commit or file.
import { describe, expect, test } from "bun:test";
import { registryError } from "../../../packages/hub/src/adapters/source-bindings/github-calls.ts";
import {
  RegistryDeniedError,
  RegistryOperationError,
  TransientRegistryError,
} from "../../../packages/hub/src/core/source-bindings/git-ref-store.ts";
import {
  FAILURE_CLASSES,
  type FailureClass,
} from "../../../plugin/shared/outbound/failure.ts";
import type { FakeFile } from "./fake-repository.ts";
import {
  type GitHubRegistry,
  githubRegistry,
  LOCATION,
  refuseUnknownRequests,
  seed,
} from "./github-registry.ts";

refuseUnknownRequests();

const README = { "README.md": "Source bindings.\n" };
const { branch } = LOCATION;

/** A registry with one commit, and that commit. */
function seeded(): GitHubRegistry & { head: string } {
  const registry = githubRegistry();
  const [head] = seed(registry.repository, [README]) as [string];
  return { ...registry, head };
}

type Answer = () => Response;

/** Answers every request of `operation` with `answer`. */
function answering(
  registry: GitHubRegistry,
  operation: string | null,
  answer: Answer,
): void {
  registry.fake.hook = (request, serve) =>
    operation === null || request.operation === operation ? answer() : serve();
}

const graphqlErrors = (...types: (string | undefined)[]): Answer => {
  const errors = types.map((type) => ({ type, message: "refused" }));
  return () => Response.json({ data: null, errors });
};
const http = (status: number, headers = {}): Answer => {
  return () => Response.json({ message: "refused" }, { status, headers });
};

describe("the failure classes", () => {
  const ERRORS = {
    unauthorized: RegistryDeniedError,
    "not-found": RegistryDeniedError,
    unreachable: TransientRegistryError,
    "server-fault": TransientRegistryError,
    "too-costly": TransientRegistryError,
    "local-contention": TransientRegistryError,
    "rate-limited": RegistryOperationError,
    invalid: RegistryOperationError,
  } satisfies Record<FailureClass, unknown>;

  for (const code of FAILURE_CLASSES)
    test(`a call that failed as ${code} is a ${ERRORS[code].name}`, () => {
      const error = registryError({ code, reason: "GitHub said so" }, "a read");
      expect(error).toBeInstanceOf(ERRORS[code]);
      expect(error.message).toBe("a read: GitHub said so");
    });

  const answers: [string, Answer, unknown][] = [
    ["HTTP 401", http(401), RegistryDeniedError],
    ["HTTP 403", http(403), RegistryDeniedError],
    ["HTTP 404", http(404), RegistryDeniedError],
    ["a hidden repository", graphqlErrors("NOT_FOUND"), RegistryDeniedError],
    ["a forbidden field", graphqlErrors("FORBIDDEN"), RegistryDeniedError],
    ["HTTP 502", http(502), TransientRegistryError],
    [
      "a query past its node limit",
      graphqlErrors("MAX_NODE_LIMIT_EXCEEDED"),
      TransientRegistryError,
    ],
    [
      "a connection that breaks",
      () => {
        throw new TypeError("the connection was reset");
      },
      TransientRegistryError,
    ],
    ["HTTP 429", http(429), RegistryOperationError],
    [
      "HTTP 403 with nothing left to spend",
      http(403, { "x-ratelimit-remaining": "0" }),
      RegistryOperationError,
    ],
    ["a spent quota", graphqlErrors("RATE_LIMITED"), RegistryOperationError],
    ["HTTP 422", http(422), RegistryOperationError],
    ["an error of no type", graphqlErrors(undefined), RegistryOperationError],
    [
      "an answer that is not JSON",
      () => new Response("<html>"),
      RegistryOperationError,
    ],
  ];
  for (const [name, answer, expected] of answers)
    test(`${name} fails a read, and is no absent branch`, async () => {
      const registry = seeded();
      answering(registry, null, answer);
      const read = registry.store().readRef(branch);
      await expect(read).rejects.toBeInstanceOf(expected);
    });

  test("a repository whose answer also carries an error is not read", async () => {
    const registry = seeded();
    registry.fake.hook = async (_request, serve) => {
      const answer = (await serve().json()) as object;
      return Response.json({ ...answer, errors: [{ message: "partial" }] });
    };
    await expect(registry.store().readRef(branch)).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
  });
});

describe("an answer that is partial or out of shape", () => {
  const { head } = seeded();
  /** The repository as GitHub identifies it, with `fields`. */
  const answer =
    (fields: object): Answer =>
    () =>
      Response.json({
        data: {
          repository: {
            id: "R_4004",
            databaseId: 4004,
            owner: { databaseId: 9001 },
            ...fields,
          },
        },
      });
  const blob = (fields: object) => ({
    c0: { __typename: "Commit", oid: head },
    c1: { __typename: "Commit", oid: head },
    f0: {
      __typename: "Blob",
      text: "{}\n",
      isBinary: false,
      isTruncated: false,
      byteSize: 3,
      ...fields,
    },
    f1: null,
  });
  const node = (fields: object = {}) => ({
    oid: head,
    parents: { totalCount: 0, nodes: [] },
    ...fields,
  });
  const history = (...nodes: unknown[]) => ({ object: { history: { nodes } } });

  const refs: [string, object][] = [
    ["no ref at all", {}],
    ["a ref with no target", { ref: { target: null } }],
    ["a ref to a tag", { ref: { target: { __typename: "Tag", oid: head } } }],
    [
      "a ref to no object",
      { ref: { target: { __typename: "Commit", oid: "HEAD" } } },
    ],
  ];
  for (const [name, fields] of refs)
    test(`${name} is an error, never an absent branch`, async () => {
      const registry = seeded();
      answering(registry, "JigRegistryRef", answer(fields));
      await expect(registry.store().readRef(branch)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });

  const identities: [string, object][] = [
    ["no IDs", { databaseId: null }],
    ["its ID as text", { databaseId: "4004" }],
    ["no owner", { owner: null }],
    ["an owner of another kind", { owner: {} }],
  ];
  for (const [name, fields] of identities)
    test(`a repository with ${name} is not the registry`, async () => {
      const registry = seeded();
      answering(registry, "JigRegistryRef", answer({ ref: null, ...fields }));
      await expect(registry.store().readRef(branch)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });

  test("no repository and no error is a denial", async () => {
    const registry = seeded();
    answering(registry, "JigRegistryRef", () =>
      Response.json({ data: { repository: null } }),
    );
    await expect(registry.store().readRef(branch)).rejects.toBeInstanceOf(
      RegistryDeniedError,
    );
  });

  const histories: [string, object][] = [
    ["no such commit", { object: null }],
    ["an object that is no commit", { object: {} }],
    ["a history without the commit", history()],
    ["a commit with no parents listed", history(node({ parents: null }))],
    ["a commit with no OID", history(node({ oid: null }))],
    [
      "fewer parents than it counts",
      history(node({ parents: { totalCount: 1, nodes: [] } })),
    ],
    [
      "a parent with no OID",
      history(node({ parents: { totalCount: 1, nodes: [null] } })),
    ],
  ];
  for (const [name, fields] of histories)
    test(`${name} is an error, never a first commit`, async () => {
      const registry = seeded();
      answering(registry, "JigRegistryHistory", answer(fields));
      await expect(registry.store().readCommit(head)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
    });

  const files: [string, object][] = [
    ["no file and no commit", { c0: null, f0: null, f1: null }],
    [
      "another commit",
      { ...blob({}), c0: { __typename: "Commit", oid: "1".repeat(40) } },
    ],
    ["a commit and no word of the file", { ...blob({}), f0: undefined }],
    ["a directory", { ...blob({}), f0: { __typename: "Tree" } }],
    ["a file that is not text", blob({ isBinary: true, text: null })],
    ["a file GitHub cut short", blob({ isTruncated: true })],
    ["a file of unknown kind", blob({ isBinary: null })],
    ["a file with fewer bytes than it has", blob({ byteSize: 4 })],
  ];
  for (const [name, fields] of files)
    test(`${name} is an error, never a missing file`, async () => {
      const registry = seeded();
      answering(registry, "JigRegistryFiles", answer(fields));
      await expect(
        registry.store().readFile(head, "README.md"),
      ).rejects.toBeInstanceOf(RegistryOperationError);
    });

  test("a directory, a binary file and a cut one are told from text by what GitHub says of them", async () => {
    const registry = githubRegistry();
    const file = (fields: Partial<FakeFile>): FakeFile => ({
      mode: "100644",
      text: "{}\n",
      ...fields,
    });
    const [oid] = seed(registry.repository, [
      {
        "repos/1001.json": file({}),
        "binary.json": file({ binary: true }),
        "long.json": file({ truncated: true }),
      },
    ]) as [string];
    const store = registry.store();
    expect(await store.readFile(oid, "repos/1001.json")).toBe("{}\n");
    for (const path of ["repos", "binary.json", "long.json"])
      await expect(store.readFile(oid, path)).rejects.toBeInstanceOf(
        RegistryOperationError,
      );
  });

  const submodule: FakeFile = { mode: "160000", text: "", submodule: true };
  const README_FILE = { "README.md": "Source bindings.\n" };
  const odd: [string, string, Record<string, FakeFile | string>][] = [
    [
      "at the record's path",
      "repos/1001.json",
      { "repos/1001.json": submodule },
    ],
    [
      "in place of the records' directory",
      "repos/1001.json",
      { repos: submodule },
    ],
    [
      "at the declaration's path",
      "org-default.json",
      { "org-default.json": submodule },
    ],
  ];
  for (const [name, path, files] of odd)
    test(`a submodule ${name} is an error, never a missing file`, async () => {
      const registry = githubRegistry();
      const oids = seed(registry.repository, [
        { ...README_FILE, ...files },
        { ...README_FILE, ...files, "other.json": "{}\n" },
      ]);
      const store = registry.store();
      for (const oid of oids)
        await expect(store.readFile(oid, path)).rejects.toBeInstanceOf(
          RegistryOperationError,
        );
    });

  for (const entry of [null, {}, { name: null }, { name: "" }])
    test(`a listed entry of ${JSON.stringify(entry)} proves no file absent`, async () => {
      for (const path of ["org-default.json", "repos/1001.json"]) {
        const registry = githubRegistry();
        const [oid] = seed(registry.repository, [
          { ...README_FILE, "repos/2002.json": "{}\n", [path]: submodule },
        ]) as [string];
        const name = path.split("/").at(-1);
        registry.fake.hook = async (request, serve) => {
          if (request.operation !== "JigRegistryAbsence") return serve();
          const answer = await serve().text();
          return new Response(
            answer.replace(`{"name":"${name}"}`, JSON.stringify(entry)),
          );
        };
        await expect(
          registry.store().readFile(oid, path),
        ).rejects.toBeInstanceOf(RegistryOperationError);
      }
    });

  test("a file is absent before it was added and after it was removed, whatever stood there between", async () => {
    const registry = githubRegistry();
    const oids = seed(registry.repository, [
      README_FILE,
      { ...README_FILE, "a.json": submodule },
      README_FILE,
      { ...README_FILE, "a.json": "{}\n" },
      README_FILE,
    ]);
    const store = registry.store();
    for (const oid of oids.toReversed()) await store.readCommit(oid);
    const read = (at: number) => store.readFile(oids[at] as string, "a.json");
    expect([
      await read(0),
      await read(2),
      await read(3),
      await read(4),
    ]).toEqual([null, null, "{}\n", null]);
    await expect(read(1)).rejects.toBeInstanceOf(RegistryOperationError);
  });

  test("a submodule that once stood in place of the records' directory is seen where it stood", async () => {
    const registry = githubRegistry();
    const oids = seed(registry.repository, [
      README_FILE,
      { ...README_FILE, repos: submodule },
      README_FILE,
      { ...README_FILE, "repos/2002.json": "{}\n" },
    ]);
    const store = registry.store();
    for (const oid of oids.toReversed()) await store.readCommit(oid);
    const read = (at: number) =>
      store.readFile(oids[at] as string, "repos/1001.json");
    expect([await read(0), await read(2), await read(3)]).toEqual([
      null,
      null,
      null,
    ]);
    await expect(read(1)).rejects.toBeInstanceOf(RegistryOperationError);
  });

  test("an object a write did not name is an error", async () => {
    const registry = seeded();
    const write = () =>
      registry.store().writeCommit({
        parent: head,
        files: { "a.json": "{}\n" },
        message: "a change",
        timeMs: 0,
      });
    for (const route of ["git/trees", "git/commits"])
      for (const body of [{}, { sha: "main" }, []]) {
        registry.fake.hook = (request, serve) =>
          request.route.endsWith(route) ? Response.json(body) : serve();
        await expect(write()).rejects.toBeInstanceOf(RegistryOperationError);
      }
  });

  test("a commit written on one the registry does not hold is an error", async () => {
    const registry = seeded();
    await expect(
      registry.store().writeCommit({
        parent: "1".repeat(40),
        files: { "a.json": "{}\n" },
        message: "a change",
        timeMs: 0,
      }),
    ).rejects.toBeInstanceOf(RegistryOperationError);
    expect(registry.fake.operations()).toEqual(["JigRegistryTree"]);
  });
});

describe("reading ahead", () => {
  test("only the query that holds the file asked for can fail its read", async () => {
    const registry = githubRegistry();
    const oids = seed(
      registry.repository,
      Array.from({ length: 60 }, (_, i) => ({ "n.json": `${i}\n` })),
    );
    const store = registry.store();
    const [first, last] = [oids[0] as string, oids.at(-1) as string];
    await store.readCommit(last);
    for (const oid of oids.toReversed()) await store.readCommit(oid);
    registry.fake.hook = (request, serve) =>
      JSON.stringify(request.body).includes(last) ? http(422)() : serve();
    expect(await store.readFile(first, "n.json")).toBe("0\n");
    await expect(store.readFile(last, "n.json")).rejects.toBeInstanceOf(
      RegistryOperationError,
    );
    // A failed read is not kept: the next one asks again.
    registry.fake.hook = null;
    expect(await store.readFile(last, "n.json")).toBe("59\n");
  });
});

describe("the time an operation may take", () => {
  test("a request that never answers ends at the deadline as an outage", async () => {
    const registry = seeded();
    registry.fake.hook = ({ signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener("abort", () => reject(signal.reason));
      return promise;
    };
    const store = registry.store({ timeoutMs: 20 });
    await expect(store.readRef(branch)).rejects.toBeInstanceOf(
      TransientRegistryError,
    );
    await expect(
      store.updateRef(branch, registry.head, registry.head),
    ).rejects.toBeInstanceOf(TransientRegistryError);
  });

  test("a call's own signal stops a request that never answers", async () => {
    const registry = seeded();
    const stop = new AbortController();
    registry.fake.hook = ({ signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener("abort", () => reject(signal.reason));
      queueMicrotask(() => stop.abort());
      return promise;
    };
    await expect(
      registry.store({ timeoutMs: 10_000 }).readRef(branch, {
        signal: stop.signal,
      }),
    ).rejects.toBeInstanceOf(TransientRegistryError);
  });

  test("a call's own timeout bounds a request below the adapter default", async () => {
    const registry = seeded();
    registry.fake.hook = ({ signal }) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      signal?.addEventListener("abort", () => reject(signal.reason));
      return promise;
    };
    await expect(
      registry.store().readRef(branch, { timeoutMs: 20 }),
    ).rejects.toBeInstanceOf(TransientRegistryError);
  });

  test("one operation's requests share one deadline, and nothing is sent after it", async () => {
    const registry = seeded();
    registry.fake.hook = (_request, serve) => {
      registry.clock.advance(2_500);
      return serve();
    };
    await expect(
      registry.store().writeCommit({
        parent: registry.head,
        files: { "a.json": "{}\n" },
        message: "a change",
        timeMs: 0,
      }),
    ).rejects.toBeInstanceOf(TransientRegistryError);
    expect(registry.fake.operations()).toEqual([
      "JigRegistryTree",
      `POST repos/${LOCATION.owner}/${LOCATION.repository}/git/trees`,
    ]);
  });
});

describe("the cost ledger", () => {
  test("every request is recorded by its operation and the registry's name", async () => {
    const registry = seeded();
    const store = registry.store();
    const commit = await store.writeCommit({
      parent: registry.head,
      files: { "a.json": "{}\n" },
      message: "a change",
      timeMs: 0,
    });
    await store.updateRef(branch, commit, registry.head);
    await store.protection(branch);
    expect(registry.calls).toHaveLength(registry.fake.requests.length);
    expect(new Set(registry.calls.map((call) => call.repository))).toEqual(
      new Set([`${LOCATION.owner}/${LOCATION.repository}`]),
    );
    expect(registry.calls.map((call) => call.operation)).toEqual(
      expect.arrayContaining(["JigRegistryTree", "JigRegistryUpdate"]),
    );
  });
});
