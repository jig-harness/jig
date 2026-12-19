// Scope: the operator's configuration of registries: what one entry names,
// and each configuration that is refused rather than read in part.
import { describe, expect, test } from "bun:test";
import { parseRegistryConfiguration } from "../registry-configuration.ts";

const FIRST = {
  forgeId: "github.com",
  owner: "example-owner",
  ownerId: "9001",
  repository: ".jig-hub-authority",
  repositoryId: "4004",
  branch: "main",
};
const ATTESTATION = { id: 70, updatedAt: "2026-01-02T03:04:05.678+02:00" };
const OTHER = { ...FIRST, owner: "other-owner", ownerId: "9002" };

const parse = (...registries: unknown[]) =>
  parseRegistryConfiguration({ registries });

describe("the registries a configuration names", () => {
  test("an entry gives its location, its repository's ID and its attestations", () => {
    const { repositoryId, ...location } = FIRST;
    expect(
      parse(
        {
          ...FIRST,
          trackerInstanceIds: ["tracker-1", "tracker-2"],
          rulesetAttestations: [ATTESTATION],
        },
        OTHER,
      ),
    ).toEqual({
      ok: true,
      value: [
        {
          location: {
            ...location,
            trackerInstanceIds: ["tracker-1", "tracker-2"],
            provenance: "operator-config",
          },
          repositoryId,
          rulesetAttestations: [ATTESTATION],
        },
        {
          location: {
            ...location,
            owner: "other-owner",
            ownerId: "9002",
            trackerInstanceIds: [],
            provenance: "operator-config",
          },
          repositoryId,
          rulesetAttestations: [],
        },
      ],
    });
  });

  test("no registry at all is a configuration that names none", () => {
    expect(parse()).toEqual({ ok: true, value: [] });
  });

  test("the same namespace ID on two forges is two namespaces", () => {
    expect(parse(FIRST, { ...FIRST, forgeId: "forge-2" })).toMatchObject({
      ok: true,
    });
  });
});

describe("a configuration that is refused", () => {
  const refused = (value: unknown, problem: string) =>
    expect(parseRegistryConfiguration(value)).toEqual({
      ok: false,
      problem: expect.stringContaining(problem),
    });

  const whole: [string, unknown, string][] = [
    ["nothing", null, "is not an object"],
    ["a list", [FIRST], "is not an object"],
    ["no list of registries", {}, "has no list of registries"],
    ["a second key", { registries: [], registry: FIRST }, "registry"],
  ];
  for (const [name, value, problem] of whole)
    test(`${name}`, () => refused(value, problem));

  const entries: [string, unknown, string][] = [
    ["an entry that is no object", "main", "is not an object"],
    ["a key it does not know", { ...FIRST, token: "x" }, "token"],
    [
      "a provenance of its own",
      { ...FIRST, provenance: "forge-convention" },
      "provenance",
    ],
    ["a branch in revision syntax", { ...FIRST, branch: "main~1" }, "branch"],
    [
      "a tracker instance listed twice",
      { ...FIRST, trackerInstanceIds: ["tracker-1", "tracker-1"] },
      "twice",
    ],
    [
      "a repository ID as a number",
      { ...FIRST, repositoryId: 4004 },
      "has a repositoryId that",
    ],
    [
      "attestations that are no list",
      { ...FIRST, rulesetAttestations: ATTESTATION },
      "is not a list",
    ],
    [
      "two attestations of one ruleset",
      { ...FIRST, rulesetAttestations: [ATTESTATION, ATTESTATION] },
      "twice",
    ],
    ...Object.keys(FIRST).map((key): [string, unknown, string] => [
      `no ${key}`,
      { ...FIRST, [key]: undefined },
      key,
    ]),
  ];
  for (const [name, entry, problem] of entries)
    test(`an entry with ${name}, named by its place`, () => {
      refused({ registries: [OTHER, entry] }, problem);
      refused({ registries: [OTHER, entry] }, "registry 2 ");
    });

  const attestations: [string, unknown][] = [
    ["that is no object", 70],
    ["with a key it does not know", { ...ATTESTATION, by: "example-owner" }],
    ["with no ruleset", { updatedAt: ATTESTATION.updatedAt }],
    ["with a ruleset's name for its id", { ...ATTESTATION, id: "registry" }],
    ["with no time", { id: 70 }],
    ["with no offset in its time", { id: 70, updatedAt: "2026-01-02T03:04" }],
  ];
  for (const [name, attestation] of attestations)
    test(`an attestation ${name}`, () =>
      refused(
        { registries: [{ ...FIRST, rulesetAttestations: [attestation] }] },
        "ruleset attestation 1 ",
      ));

  test("two registries for one namespace, whatever else differs", () => {
    refused(
      {
        registries: [
          FIRST,
          { ...FIRST, repository: "bindings", repositoryId: "4005" },
        ],
      },
      "two registries cover namespace 9001 of forge github.com",
    );
  });

  test("two registries for one tracker instance", () => {
    refused(
      {
        registries: [
          { ...FIRST, trackerInstanceIds: ["tracker-1"] },
          { ...OTHER, trackerInstanceIds: ["tracker-2", "tracker-1"] },
        ],
      },
      "two registries cover tracker instance tracker-1",
    );
  });
});
