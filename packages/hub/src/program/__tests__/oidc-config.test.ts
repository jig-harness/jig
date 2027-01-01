import { expect, test } from "bun:test";
import type { ViewerCapability } from "@jig/protocol/contract";
import { clientSecret, readOidc } from "../oidc-config.ts";

const grant = {
  group: "engineering",
  repositories: ["sample/widgets"],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
};
const oidc = {
  issuer: "https://company.example.test",
  clientId: "hub-client",
  clientSecretFile: "/run/secrets/oidc-client",
  scopes: ["openid", "profile", "email", "groups"],
  endpointHosts: ["keys.example.test"],
  groupClaim: "groups",
  groupGrants: [grant, { ...grant, group: "readers", repositories: "all" }],
};
const HUB = { authMode: "both", dashboardOrigin: "https://hub.example.test" };

test("the mapping is read as it is written, in one order", () => {
  expect(readOidc(undefined, { authMode: "front" })).toBeUndefined();
  expect(readOidc(oidc, HUB)).toEqual({
    ...oidc,
    groupGrants: [
      { ...grant, capabilities: ["health.read", "work.read"] },
      {
        ...grant,
        group: "readers",
        repositories: "all",
        capabilities: ["health.read", "work.read"],
      },
    ],
  } as never);
  expect(
    readOidc({ ...oidc, endpointHosts: [], groupGrants: [] }, HUB),
  ).toMatchObject({ endpointHosts: [], groupGrants: [] });
});

test("a group may see the machines of its teams", () => {
  const teams = {
    ...grant,
    capabilities: ["health.read", "work.read"],
    fleetScope: "team-scoped",
  };
  expect(readOidc({ ...oidc, groupGrants: [teams] }, HUB)).toMatchObject({
    groupGrants: [teams],
  });
});

const mapped = (change: object) => ({
  ...oidc,
  groupGrants: [{ ...grant, ...change }],
});

test("a group can give the rights to see and to operate, and no other right", () => {
  // Every right has to be named here, so a new one is decided on purpose.
  const given: Record<ViewerCapability, boolean> = {
    "work.read": true,
    "health.read": true,
    "fleet.read": true,
    "work.operate": true,
    "work.merge": false,
    "fleet.admin": false,
    "hub.export": false,
    "teams.configure": false,
  };
  for (const [right, may] of Object.entries(given)) {
    const read = () => readOidc(mapped({ capabilities: [right] }), HUB);
    if (may) expect(read).not.toThrow();
    else expect(read).toThrow(`${right} is given per person`);
  }
});

test.each([
  ["work.merge", mapped({ capabilities: ["work.read", "work.merge"] })],
  ["fleet.admin", mapped({ capabilities: ["fleet.admin"] })],
  ["hub.export is given per person", mapped({ capabilities: ["hub.export"] })],
  [
    "teams.configure is given per person",
    mapped({ capabilities: ["teams.configure"] }),
  ],
  ["capabilities", mapped({ capabilities: ["work.write"] })],
  ["capabilities", mapped({ capabilities: [] })],
  ["fleetScope", mapped({ fleetScope: "owned" })],
  [
    "team-scoped needs health.read or fleet.read",
    mapped({ fleetScope: "team-scoped", capabilities: ["work.read"] }),
  ],
  ["group", mapped({ group: "" })],
  ["repositories", mapped({ repositories: ["Sample/Widgets"] })],
  ["repositories", mapped({ repositories: "every" })],
  ["groupGrants", { ...oidc, groupGrants: [grant, grant] }],
  ["groupGrants", { ...oidc, groupGrants: { engineering: grant } }],
  ["issuer", { ...oidc, issuer: "http://company.example.test" }],
  ["issuer", { ...oidc, issuer: "https://user@company.example.test" }],
  ["issuer", { ...oidc, issuer: "https://company.example.test?tenant=1" }],
  ["groupClaim", { ...oidc, groupClaim: "" }],
  ["clientId", { ...oidc, clientId: "" }],
  ["clientId", { ...oidc, clientId: "two words" }],
  ["path", { ...oidc, clientSecretFile: "secret" }],
  ["openid", { ...oidc, scopes: ["profile"] }],
  ["offline_access", { ...oidc, scopes: ["openid", "offline_access"] }],
  ["scopes", { ...oidc, scopes: ["openid profile"] }],
  ["scopes", { ...oidc, scopes: ["openid", "openid"] }],
  ["endpointHosts", { ...oidc, endpointHosts: ["https://keys.example.test"] }],
  ["endpointHosts", { ...oidc, endpointHosts: ["keys.example.test:8443"] }],
  ["unknown", { ...oidc, unknown: true }],
])("a mapping with a wrong %s is refused", (named, value) => {
  expect(() => readOidc(value, HUB)).toThrow(named);
});

test("the client secret is one line of printable text, and no refusal quotes it", () => {
  expect(clientSecret("a-long-enough-secret\n")).toBe("a-long-enough-secret");
  for (const wrong of ["", "short", "two secret words", "a-secret\u0000here"])
    expect(() => clientSecret(wrong)).toThrow(/^Invalid oidc client secret$/);
});

test.each(["front", "hub", undefined])(
  "people of a provider need the listeners of both, not %p",
  (authMode) => {
    expect(() => readOidc(oidc, { ...HUB, authMode })).toThrow("authMode both");
  },
);

test.each(["http://hub.example.test", undefined])(
  "people of a provider need a dashboard over HTTPS, not %p",
  (dashboardOrigin) => {
    expect(() => readOidc(oidc, { ...HUB, dashboardOrigin })).toThrow("HTTPS");
  },
);
