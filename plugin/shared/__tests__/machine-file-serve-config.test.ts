import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMachineFile } from "../../../packages/harness/src/shared/machine-file/config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});
function read(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "jig-serve-"));
  dirs.push(dir);
  const file = join(dir, "dispatch.yaml");
  writeFileSync(file, JSON.stringify(value));
  return readMachineFile(file);
}

describe("the host's served people", () => {
  it("reads tracker identities and forge logins, and defaults to no people", () => {
    const people = [
      {
        name: "maintainer",
        forge: ["person", "person-work"],
        tracker: { github: "person", linear: "person@example.com" },
      },
    ];
    const config = read({ serve: people });
    expect(config.ok && config.value?.serve).toEqual(people);
    const empty = read({});
    expect(empty.ok && empty.value?.serve).toEqual([]);
  });
  it("refuses unknown keys and ambiguous identities instead of widening the host's reach", () => {
    for (const serve of [
      [
        {
          name: "person",
          forge: [],
          tracker: { github: "person" },
          extra: true,
        },
      ],
      [{ name: "person", forge: ["person"], tracker: { unknown: "person" } }],
      [
        {
          name: "person",
          forge: ["person", "PERSON"],
          tracker: { github: "person" },
        },
      ],
      [{ name: "person", forge: ["person"], tracker: { github: "" } }],
      [
        { name: "a", forge: ["person"], tracker: { github: "a" } },
        { name: "b", forge: ["PERSON"], tracker: { github: "b" } },
      ],
      [
        { name: "a", forge: ["a"], tracker: { github: "person" } },
        { name: "b", forge: ["b"], tracker: { github: "PERSON" } },
      ],
    ])
      expect(read({ serve }).ok).toBe(false);
  });
});

describe("the host's default repository for unlabelled served items", () => {
  const repo = (path: string) => ({ path, stages: ["pickup"] });
  const repositories = [repo("/srv/web"), repo("/srv/api")];

  it("reads one repository per tracker namespace, case folded", () => {
    const config = read({
      repositories,
      serve_defaults: { "LINEAR:ENG": "/srv/api" },
    });
    expect(config.ok && config.value?.serveDefaults).toEqual({
      "linear:eng": "/srv/api",
    });
    const none = read({ repositories });
    expect(none.ok && none.value?.serveDefaults).toEqual({});
  });

  it("refuses a default that is not listed, a team written twice and a malformed entry", () => {
    for (const serve_defaults of [
      { "linear:ENG": "/srv/other" },
      { "linear:ENG": "/srv/api", "LINEAR:eng": "/srv/web" },
      { ENG: "srv/api" },
      { ENG: 3 },
      ["/srv/api"],
    ])
      expect(read({ repositories, serve_defaults }).ok).toBe(false);
  });

  it("refuses a namespace outside the documented adapter grammar", () => {
    for (const namespace of [
      "ENG",
      "linera:ENG",
      "linear:",
      "jira:ENG",
      "jira::ENG",
      "jira:site:ENG:extra",
      "jira:http://example.atlassian.net:ENG",
      "jira:https://example.atlassian.net:",
      "jira:https://example.atlassian.net:8443:ENG",
    ])
      expect(
        read({ repositories, serve_defaults: { [namespace]: "/srv/api" } }).ok,
      ).toBe(false);
  });

  it("accepts a Jira namespace whose site keeps its scheme", () => {
    for (const namespace of [
      "jira:https://example.atlassian.net:eng",
      "JIRA:https://Example.atlassian.net:ENG",
    ]) {
      const result = read({
        repositories,
        serve_defaults: { [namespace]: "/srv/api" },
      });
      expect(result.ok).toBe(true);
    }
  });
});
