import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignInReport } from "../../identity/sign-in-report.ts";
import { createScriptedClock } from "../../core/__tests__/scripted-clock.ts";
import type { RawOidcResponse } from "../../oidc/transport.ts";
import { type DoctorOptions, jiraFindings, signInFindings } from "../doctor.ts";
import { findingLine } from "../finding.ts";
import { Refusal } from "../failure.ts";

const ISSUER = "https://company.example.test";
const SECRET = "the-hub's-own-client-secret";

const report: SignInReport = {
  issuer: ISSUER,
  names: [{ issuer: ISSUER, viewers: ["oidc:one"] }],
  frontViewers: ["front:owner@example.test"],
  groups: { signIns: 3, missing: 0, malformed: 0, "too-many": 0, unmapped: 0 },
  letsIn: { groups: 1, people: 0 },
  teams: [],
  damagedTeams: [],
};
const discovery = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/keys`,
  code_challenge_methods_supported: ["S256"],
};
const grant = {
  group: "engineering",
  repositories: "all",
  capabilities: ["work.read"],
  fleetScope: "none",
};

let directory = "";
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-doctor-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

interface World {
  /** Changes to the settings of the Hub, and to those of `oidc`. */
  readonly hub?: object;
  readonly oidc?: object;
  readonly secret?: { readonly content?: string; readonly mode?: number };
  /** Changes to the provider's document, or another answer altogether. */
  readonly discovery?: object;
  readonly answer?: Partial<RawOidcResponse>;
  readonly address?: string;
  readonly report?: Partial<SignInReport>;
  readonly ask?: DoctorOptions["ask"];
}

/** What doctor says about a Hub that is right but for these changes. */
async function said(world: World = {}) {
  const { content = SECRET, mode = 0o600 } = world.secret ?? {};
  const clientSecretFile = join(directory, "client-secret");
  writeFileSync(clientSecretFile, content);
  chmodSync(clientSecretFile, mode);
  const file = join(directory, "hub.json");
  writeFileSync(
    file,
    JSON.stringify({
      authMode: "both",
      dashboardOrigin: "https://jig.example.test",
      oidc: {
        issuer: ISSUER,
        clientId: "hub-client",
        clientSecretFile,
        scopes: ["openid", "groups"],
        endpointHosts: [],
        groupClaim: "groups",
        groupGrants: [grant],
        ...world.oidc,
      },
      ...world.hub,
    }),
  );
  const sent: string[] = [];
  const findings = await signInFindings(file, {
    transport: {
      clock: createScriptedClock(),
      lookup: async () => [
        { address: world.address ?? "198.51.100.42", family: 4 },
      ],
      async sendRaw({ url }) {
        sent.push(url);
        return {
          status: 200,
          retryAfterHeader: null,
          body: JSON.stringify({ ...discovery, ...world.discovery }),
          ...world.answer,
        };
      },
    },
    ask:
      world.ask ??
      (async () => ({ ok: true, value: { ...report, ...world.report } })),
  });
  // Whatever is wrong, the secret is never in what is said.
  for (const secret of [SECRET, content.trim() || SECRET])
    expect(JSON.stringify(findings)).not.toContain(secret);
  return { findings, sent };
}

/** The checks that found something, each with its level and what it says. */
const wrong = async (world: World) =>
  (await said(world)).findings
    .filter(({ level }) => level !== "ok")
    .map(({ level, check, text }) => `${level} ${check}: ${text}`);

test("a Hub that is set up right passes every check with one question to the provider", async () => {
  const { findings, sent } = await said();
  expect(findings.map(({ level, check }) => `${level} ${check}`)).toEqual([
    "ok settings",
    "ok redirect",
    "ok secret",
    "ok provider",
    "ok issuer",
    "ok front",
    "ok people",
    "ok groups",
  ]);
  expect(findings[1]?.text).toEndWith(
    " https://jig.example.test/auth/callback",
  );
  expect(sent).toEqual([`${ISSUER}/.well-known/openid-configuration`]);
});

test("a Hub without company sign-in has nothing to check", async () => {
  expect(await wrong({ hub: { oidc: undefined } })).toEqual([
    "warn settings: This Hub has no oidc settings: nobody signs in here.",
  ]);
});

test("the only grant for the front is named, since doctor does not know the owner", async () => {
  const front = async (frontViewers: readonly string[]) =>
    (await said({ report: { frontViewers } })).findings.find(
      ({ check }) => check === "front",
    );
  expect(await front(["front:bo@example.test"])).toMatchObject({
    level: "ok",
    text: "Only front:bo@example.test may come in through the front without signing in. If that is not the owner, revoke it.",
  });
  expect(await front([])).toMatchObject({
    level: "ok",
    text: "Nobody may come in through the front without signing in.",
  });
});

test("company sign-in that lets nobody in is a warning that names nobody and says what to do", async () => {
  const none = { letsIn: { groups: 0, people: 0 } };
  const people = async (world: World) =>
    (await said(world)).findings.find(({ check }) => check === "people");
  const empty = await people({ oidc: { groupGrants: [] }, report: none });
  expect(empty).toEqual({
    level: "warn",
    check: "people",
    text: "Company sign-in is on and lets nobody in: groupGrants is empty, and nobody is allowed by name. Add a group to groupGrants and restart the Hub, or allow a person by oidc-subject.",
  });
  // The settings have a group that the running Hub does not know of.
  const waiting = await people({ report: none });
  expect(waiting).toEqual({
    level: "warn",
    check: "people",
    text: "Company sign-in is on and lets nobody in: the running Hub started without the groups that groupGrants has now, and nobody is allowed by name. Restart the Hub.",
  });
  // One way in is enough, and it is not told whose it is.
  for (const letsIn of [
    { groups: 0, people: 1 },
    { groups: 2, people: 0 },
  ])
    expect(await people({ report: { letsIn } })).toEqual({
      level: "ok",
      check: "people",
      text: `Company sign-in can let people in. Groups in groupGrants: ${letsIn.groups}. People allowed by name: ${letsIn.people}. Whether a group has members, and is sent, shows only when one of them signs in.`,
    });
  expect(await people({ report: { letsIn: undefined } })).toEqual({
    level: "warn",
    check: "people",
    text: "The running Hub is of an earlier release and does not say whether company sign-in lets anybody in. Restart it with this release.",
  });
  // One that started without company sign-in is told to restart already.
  expect(await people({ report: { ...none, issuer: null } })).toBeUndefined();
});

test("a name cannot steer the terminal it is told on", () => {
  const text = "front:\u001b[2Jbo\u202e";
  const line = findingLine({ level: "warn", check: "front", text });
  expect(line).toStartWith("warn front: front:");
  expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
});

test("some people without a mapped group are no fault, and are counted", async () => {
  const { findings } = await said({
    report: { groups: { ...tally, unmapped: 1 } },
  });
  expect(findings.at(-1)).toEqual({
    level: "ok",
    check: "groups",
    text: "Every sign-in since the Hub started named its groups (4). 1 had no group that groupGrants names.",
  });
});

const tally = {
  signIns: 4,
  missing: 0,
  malformed: 0,
  "too-many": 0,
  unmapped: 0,
};
test.each<[what: string, world: World, says: string]>([
  [
    "authMode",
    { hub: { authMode: "front" } },
    "fail settings: oidc needs authMode both",
  ],
  [
    "a missing setting",
    { oidc: { clientId: undefined } },
    "fail settings: In oidc: clientId is missing",
  ],
  [
    "an unknown setting",
    { oidc: { clientSecret: SECRET } },
    "fail settings: In oidc: 1 unknown field",
  ],
  [
    "a secret as the name of a setting",
    { oidc: { [SECRET]: true } },
    "fail settings: In oidc: 1 unknown field",
  ],
  [
    "the issuer",
    { oidc: { issuer: "http://company.example.test" } },
    "fail settings: Invalid oidc issuer",
  ],
  [
    "the client ID",
    { oidc: { clientId: "" } },
    "fail settings: Invalid oidc clientId",
  ],
  [
    "the secret in place of its file",
    { oidc: { clientSecretFile: SECRET } },
    "fail settings: Invalid oidc clientSecretFile",
  ],
  [
    "the scopes",
    { oidc: { scopes: ["profile"] } },
    "fail settings: Invalid oidc scopes: openid is needed",
  ],
  [
    "an endpoint host",
    { oidc: { endpointHosts: ["https://keys"] } },
    "fail settings: Invalid oidc endpointHosts",
  ],
  [
    "the claim",
    { oidc: { groupClaim: "" } },
    "fail settings: Invalid oidc groupClaim",
  ],
  [
    "a group's right to merge",
    { oidc: { groupGrants: [{ ...grant, capabilities: ["work.merge"] }] } },
    "fail settings: Invalid oidc groupGrants: work.merge",
  ],
  [
    "a dashboard without HTTPS",
    { hub: { dashboardOrigin: "http://jig.example.test" } },
    "fail redirect: dashboardOrigin",
  ],
  [
    "a dashboard address with a last slash",
    { hub: { dashboardOrigin: "https://jig.example.test/" } },
    "fail redirect: dashboardOrigin",
  ],
  [
    "a secret that others may read",
    { secret: { mode: 0o640 } },
    "fail secret: clientSecretFile must be a file with mode 0600",
  ],
  [
    "a secret that nobody may write",
    { secret: { mode: 0o400 } },
    "fail secret: clientSecretFile must be a file with mode 0600",
  ],
  [
    "an empty secret",
    { secret: { content: "\n" } },
    "fail secret: clientSecretFile must hold the client secret alone",
  ],
  [
    "more than a secret",
    { secret: { content: `CLIENT = ${SECRET}` } },
    "fail secret: clientSecretFile must hold the client secret alone",
  ],
  [
    "a secret file that is not there",
    { oidc: { clientSecretFile: "/nowhere/client-secret" } },
    "fail secret: clientSecretFile cannot be read",
  ],
  [
    "a private address",
    { address: "10.0.0.7" },
    "fail provider: The issuer's host has no public address",
  ],
  [
    "a provider that fails",
    { answer: { status: 503 } },
    "fail provider: The provider gives no answer",
  ],
  [
    "a redirect",
    { answer: { status: 302 } },
    "fail provider: The provider answers with a redirect",
  ],
  [
    "no discovery document",
    { answer: { status: 404 } },
    "fail provider: The provider has no discovery document",
  ],
  [
    "a page instead of a document",
    { answer: { body: "<html>" } },
    "fail provider: The provider's discovery document cannot be read",
  ],
  [
    "another issuer",
    { discovery: { issuer: `${ISSUER}/` } },
    "fail provider: The provider calls itself by another issuer",
  ],
  [
    "an endpoint elsewhere",
    { discovery: { jwks_uri: "https://keys.example.test/keys" } },
    "fail provider: The provider has an endpoint on a host",
  ],
  [
    "no S256",
    { discovery: { code_challenge_methods_supported: ["plain"] } },
    "fail provider: The provider does not say that it takes S256",
  ],
  [
    "names of another issuer",
    {
      report: {
        names: [
          ...report.names,
          { issuer: "https://old.example.test", viewers: ["oidc:two"] },
        ],
      },
    },
    "warn issuer: 1 person allowed or revoked by name under another issuer (https://old.example.test)",
  ],
  [
    "an issuer changed since the start",
    { report: { issuer: "https://old.example.test" } },
    "warn issuer: The running Hub still has the issuer https://old.example.test",
  ],
  [
    "settings that the running Hub lacks",
    { report: { issuer: null } },
    "warn issuer: The running Hub started without company sign-in",
  ],
  [
    "teams that show their members less than they say",
    {
      report: {
        teams: [
          { team: "north", withoutGrant: ["blue", "green"], gone: [] },
          { team: "south", withoutGrant: [], gone: ["abc"] },
        ],
      },
    },
    'warn teams: north shows no machine to blue, green: groupGrants gives the group no "fleetScope": "team-scoped". south names machines that are no longer enrolled as shared ones: abc.',
  ],
  [
    "a team whose stored record is damaged",
    { report: { damagedTeams: ["north"] } },
    "fail teams: The stored record of north is damaged, so the team shows no machine to anybody. Set the team again, or remove it.",
  ],
  [
    "a second person at the front",
    {
      report: {
        frontViewers: ["front:owner@example.test", "front:bo@example.test"],
      },
    },
    "warn front: 2 people may come in through the front without signing in: front:owner@example.test, front:bo@example.test",
  ],
  [
    "nobody signed in yet",
    { report: { groups: { ...tally, signIns: 0 } } },
    "warn groups: Not known until somebody has signed in",
  ],
  [
    "no groups claim",
    { report: { groups: { ...tally, missing: 4 } } },
    "fail groups: Of 4 sign-ins since the Hub started, 4 named no groups",
  ],
  [
    "groups that nobody mapped",
    { report: { groups: { ...tally, unmapped: 4 } } },
    "warn groups: None of the 4 sign-ins since the Hub started had a group that groupGrants names",
  ],
  [
    "no groups for one and no mapped group for the others",
    { report: { groups: { ...tally, missing: 1, unmapped: 3 } } },
    "warn groups: Of 4 sign-ins since the Hub started, 1 named no groups, 3 had no group that groupGrants names",
  ],
  [
    "groups cut off for one",
    { report: { groups: { ...tally, "too-many": 1 } } },
    "warn groups: Of 4 sign-ins since the Hub started, 1 came with more groups than the provider sends",
  ],
  [
    "a claim of another form",
    { report: { groups: { ...tally, malformed: 4 } } },
    "fail groups: Of 4 sign-ins since the Hub started, 4 named groups in a form",
  ],
])("doctor names %s, and nothing else", async (_what, world, says) => {
  const lines = await wrong(world);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(says);
});

test("a Hub that is stopped leaves what only it knows open", async () => {
  const ask = () => Promise.reject(new Refusal("hub-unreachable"));
  const lines = await wrong({ ask });
  expect(lines[0]).toStartWith("warn hub: The Hub does not answer");
  expect(lines[1]).toStartWith("warn groups: Not known until");
  expect(lines).toHaveLength(2);
});

test.each([
  ["invalid-request", "warn hub: The running Hub does not know this question"],
  [
    "internal-defect",
    "fail hub: The running Hub refuses to say (internal-defect)",
  ],
])(
  "a Hub that answers %s is not taken for a stopped one",
  async (code, says) => {
    const lines = await wrong({ ask: async () => ({ ok: false, code }) });
    expect(lines[0]).toStartWith(says);
    expect(lines[1]).toStartWith("warn groups: Not known until");
    expect(lines).toHaveLength(2);
  },
);

test("a running Hub of an earlier release, which has no teams, is no fault", async () => {
  const { teams: _teams, damagedTeams: _damaged, ...earlier } = report;
  expect(
    await wrong({
      ask: async () => ({ ok: true, value: earlier as SignInReport }),
    }),
  ).toEqual([]);
});

test.each([
  ["a list", []],
  ["nothing", null],
  ["a text", SECRET],
])("a configuration that is %s fails", async (_what, content) => {
  const file = join(directory, "hub.json");
  writeFileSync(file, JSON.stringify(content));
  expect(await signInFindings(file)).toEqual([
    {
      level: "fail",
      check: "settings",
      text: "The configuration is no JSON object.",
    },
  ]);
});

test("a configuration with the fields of a finding is not told as one", async () => {
  const file = join(directory, "hub.json");
  writeFileSync(
    file,
    JSON.stringify({ level: "ok", check: "settings", text: SECRET }),
  );
  expect(await signInFindings(file)).toMatchObject([
    {
      level: "warn",
      text: "This Hub has no oidc settings: nobody signs in here.",
    },
  ]);
});

test("a configuration that is no JSON is not quoted", async () => {
  const file = join(directory, "hub.json");
  writeFileSync(file, `{ "clientSecret": ${SECRET} }`);
  expect(await signInFindings(file)).toEqual([
    {
      level: "fail",
      check: "settings",
      text: "The configuration cannot be read as JSON.",
    },
  ]);
});

test("doctor names a stopped Jira project, and asks nothing where no Jira is read", async () => {
  const file = join(directory, "jira.json");
  const asked: string[] = [];
  const said = async (
    settings: object,
    answer: Awaited<
      ReturnType<NonNullable<Parameters<typeof jiraFindings>[1]>>
    >,
  ) => {
    writeFileSync(file, JSON.stringify(settings));
    const findings = await jiraFindings(file, async (path) => {
      asked.push(path);
      return answer;
    });
    return findings.map(findingLine);
  };
  const jira = { sources: { jira: {} } };
  const rows = [
    { source: "10001", state: "another-hub", evidence: {}, hint: "PROJ is." },
    { source: "10002", state: "served" },
    // Another Hub's pull request on GitHub: `list` alone tells of that.
    { source: "a/b", state: "another-hub", otherHub: "hub-b", hint: "x" },
  ];
  for (const settings of [{}, { sources: {} }, { sources: null }])
    expect(await said(settings, { ok: true, value: rows })).toEqual([]);
  expect(asked).toEqual([]);
  expect(await said(jira, { ok: true, value: rows })).toEqual([
    expect.stringContaining("PROJ is."),
  ]);
  expect(await said(jira, { ok: true, value: [rows[1]] })).toEqual([]);
  expect(await said(jira, { ok: false, code: "hub-unreachable" })).toEqual([
    expect.stringContaining("(hub-unreachable)"),
  ]);
  writeFileSync(file, "no JSON");
  expect(await jiraFindings(file)).toEqual([]);
});
