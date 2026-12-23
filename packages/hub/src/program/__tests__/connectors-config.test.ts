import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { connectorGrants } from "../../identity/connector-grant.ts";
import type { StoredEnrollment } from "../../storage/enrollment-records.ts";
import {
  nativeViewerRepositories,
  readConnectors,
  snapshotKeyOf,
  viewerRepositories,
} from "../connectors-config.ts";

const known = [
  {
    sourceInstanceId: "github.com",
    repositoryId: "1",
    name: "sample/widgets",
    formerNames: [],
  },
];
const gadgets = {
  sourceInstanceId: "forge",
  repositoryId: "2",
  name: "sample/gadgets",
  formerNames: ["sample/old-gadgets"],
};
const key = generateKeyPairSync("ed25519").publicKey;
const snapshotKey = {
  providerId: "provider",
  sourceInstanceId: "tracker",
  publicKey: key.export({ format: "jwk" }).x,
};

describe("the connectors of a configuration", () => {
  test("add to the repositories the Hub reads itself", () => {
    expect(readConnectors(undefined, known)).toEqual({
      repositories: known,
      snapshotKeys: [],
    });
    const config = readConnectors(
      {
        repositories: [
          gadgets,
          { sourceInstanceId: "forge", repositoryId: "3", name: "sample/new" },
        ],
        snapshotKeys: [snapshotKey],
      },
      known,
    );
    expect(config.repositories).toEqual([
      ...known,
      gadgets,
      {
        sourceInstanceId: "forge",
        repositoryId: "3",
        name: "sample/new",
        formerNames: [],
      },
    ]);
    const find = snapshotKeyOf(config);
    expect(find("provider", "tracker")?.equals(key)).toBe(true);
    expect(find("provider", "forge")).toBeUndefined();
    expect(find("other", "tracker")).toBeUndefined();
  });

  test("refuses ambiguous known repository names even when connectors is omitted", () => {
    expect(() =>
      readConnectors(undefined, [
        ...known,
        {
          sourceInstanceId: "github.com",
          repositoryId: "9",
          name: "Sample/Widgets",
          formerNames: [],
        },
      ]),
    ).toThrow();
  });

  test.each([
    ["an unknown field", { unexpected: true }],
    ["no object", []],
    ["a name without its owner", { repositories: [{ ...gadgets, name: "x" }] }],
    ["a deeper name", { repositories: [{ ...gadgets, name: "a/b/c" }] }],
    [
      "a former name that is none",
      { repositories: [{ ...gadgets, formerNames: ["old"] }] },
    ],
    ["one repository twice", { repositories: [gadgets, gadgets] }],
    [
      "one ID under two names",
      { repositories: [gadgets, { ...gadgets, name: "sample/more" }] },
    ],
    [
      "a name that another repository had",
      {
        repositories: [
          gadgets,
          { ...gadgets, repositoryId: "3", name: "sample/old-gadgets" },
        ],
      },
    ],
    [
      "two repositories whose names differ only in case",
      {
        repositories: [
          gadgets,
          {
            sourceInstanceId: "forge",
            repositoryId: "3",
            name: "Sample/Gadgets",
          },
        ],
      },
    ],
    [
      "a name matching another repository's former name in another case",
      {
        repositories: [
          gadgets,
          {
            sourceInstanceId: "forge",
            repositoryId: "3",
            name: "Sample/Old-Gadgets",
          },
        ],
      },
    ],
    [
      "duplicate former names differing only in case",
      {
        repositories: [
          {
            ...gadgets,
            formerNames: ["sample/old-gadgets", "Sample/Old-Gadgets"],
          },
        ],
      },
    ],
    [
      "another ID for a repository the Hub reads",
      { repositories: [{ ...known[0], repositoryId: "9" }] },
    ],
    [
      "another ID for a repository the Hub reads differing only in case",
      {
        repositories: [
          {
            sourceInstanceId: "github.com",
            repositoryId: "9",
            name: "Sample/Widgets",
          },
        ],
      },
    ],
    ["two keys of one provider", { snapshotKeys: [snapshotKey, snapshotKey] }],
    [
      "a key of another form",
      { snapshotKeys: [{ ...snapshotKey, publicKey: "short" }] },
    ],
  ])("are refused with %s", (_, value) => {
    expect(() => readConnectors(value, known)).toThrow();
  });

  test("keep coinciding numeric IDs across forges while scoping viewer tracker work to native bindings", () => {
    const colliding = { ...gadgets, repositoryId: "1" };
    const config = readConnectors({ repositories: [colliding] }, known);
    expect(config.repositories).toEqual([...known, colliding]);
    expect(
      viewerRepositories(config, [
        { repositoryId: "1", repoId: "sample/widgets" },
      ]),
    ).toEqual([
      {
        repositoryId: "1",
        repoId: "sample/widgets",
        workPartition: 'repo:["github.com","1"]',
        trackerWork: true,
      },
      {
        repositoryId: "1",
        repoId: "sample/gadgets",
        workPartition: 'repo:["forge","1"]',
        trackerWork: false,
      },
    ]);
  });

  test("accept ambiguous viewer grant names for intake and exclude colliding connectors from viewer reads", () => {
    const sameAsNative = {
      sourceInstanceId: "forge",
      repositoryId: "3",
      name: "sample/widgets",
    };
    const caseOfNative = {
      sourceInstanceId: "github.com",
      repositoryId: "4",
      name: "Sample/Widgets",
    };
    const sharedA = {
      sourceInstanceId: "forge-a",
      repositoryId: "5",
      name: "sample/shared",
    };
    const sharedB = {
      sourceInstanceId: "forge-b",
      repositoryId: "6",
      name: "Sample/Shared",
    };
    const config = readConnectors(
      { repositories: [gadgets, sameAsNative, sharedA, sharedB] },
      known,
    );
    expect(config.repositories).toHaveLength(5);
    // One source refuses names that differ only in case at startup; viewer
    // reads still omit such a binding when handed one.
    expect(() =>
      readConnectors({ repositories: [caseOfNative] }, known),
    ).toThrow();
    const withCaseOfNative = {
      ...config,
      repositories: [
        ...config.repositories,
        { ...caseOfNative, formerNames: [] },
      ],
    };
    expect(
      viewerRepositories(withCaseOfNative, [
        { repositoryId: "1", repoId: "sample/widgets" },
      ]),
    ).toEqual([
      {
        repositoryId: "1",
        repoId: "sample/widgets",
        workPartition: 'repo:["github.com","1"]',
        trackerWork: true,
      },
      {
        repositoryId: "2",
        repoId: "sample/gadgets",
        workPartition: 'repo:["forge","2"]',
        trackerWork: false,
      },
    ]);
  });

  test("omits native repositories whose case-insensitive grant names collide with each other", () => {
    const nativeKnown = [
      {
        sourceInstanceId: "github.com",
        repositoryId: "1",
        name: "Sample/Widgets",
        formerNames: [],
      },
      {
        sourceInstanceId: "github.com",
        repositoryId: "2",
        name: "sample/widgets",
        formerNames: [],
      },
      {
        sourceInstanceId: "github.com",
        repositoryId: "3",
        name: "sample/other",
        formerNames: [],
      },
    ];
    // Startup refuses these names; viewer reads still omit them when handed.
    expect(() => readConnectors(undefined, nativeKnown)).toThrow();
    const config = {
      repositories: [...nativeKnown, gadgets],
      snapshotKeys: [],
    };
    const native = [
      { repositoryId: "1", repoId: "sample/widgets" },
      { repositoryId: "2", repoId: "sample/widgets" },
      { repositoryId: "3", repoId: "sample/other" },
    ];
    expect(viewerRepositories(config, native)).toEqual([
      {
        repositoryId: "3",
        repoId: "sample/other",
        workPartition: 'repo:["github.com","3"]',
        trackerWork: true,
      },
      {
        repositoryId: "2",
        repoId: "sample/gadgets",
        workPartition: 'repo:["forge","2"]',
        trackerWork: false,
      },
    ]);
    expect(nativeViewerRepositories(native)).toEqual([
      {
        repositoryId: "3",
        repoId: "sample/other",
        workPartition: 'repo:["github.com","3"]',
        trackerWork: true,
      },
    ]);
  });
});

describe("the grant of a connector", () => {
  const binding = (scope: string) => ({
    sourceInstanceId: "forge",
    scope,
    factFamilies: ["forge" as const],
  });
  const enrollment = {
    hostId: "host",
    role: "integration",
    status: "active",
    grantRevision: 4,
    grantExpiresAtMs: 1_000,
    scope: {
      repositories: [],
      queues: [],
      sourceBindings: [
        binding("sample/gadgets"),
        binding("sample/old-gadgets"),
        binding("sample/unknown"),
      ],
    },
  } as unknown as StoredEnrollment;
  const open = (change: {
    enrollment?: object;
    credential?: object;
    live?: boolean;
  }) => {
    const stored = { ...enrollment, ...change.enrollment } as StoredEnrollment;
    const read = connectorGrants(
      {
        findCredential: () =>
          ({
            live: change.live ?? true,
            enrollment: stored,
            incarnation: "boot",
            credential: {
              revokedAtMs: null,
              expiresAtMs: 900,
              ...change.credential,
            },
          }) as never,
      },
      [gadgets],
    );
    return (incarnation = "boot") =>
      read({
        kind: "host",
        audience: "integration",
        credentialId: "credential",
        incarnation,
        instanceId: "hub",
        recoveryEpoch: 1,
      } as Parameters<typeof read>[0]);
  };

  test("pins each configured repository under its present name only", () => {
    expect(open({})()).toEqual({
      hostId: "host",
      revision: 4,
      expiresAtMs: 900,
      sourceBindings: [
        {
          ...binding("sample/gadgets"),
          repositoryId: "2",
          aliases: ["sample/old-gadgets"],
        },
        binding("sample/old-gadgets"),
        binding("sample/unknown"),
      ],
    });
  });

  test("ends with the credential, the enrollment and the process", () => {
    expect(open({})("earlier-boot")).toBeUndefined();
    for (const change of [
      { live: false },
      { credential: { revokedAtMs: 1 } },
      { enrollment: { role: "dispatcher" } },
    ])
      expect(open(change)()).toBeUndefined();
  });
});
