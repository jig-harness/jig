import { expect, test } from "bun:test";
import { readOidc } from "../oidc-config.ts";

const grant = {
  group: "engineering",
  repositories: ["sample/widgets"],
  capabilities: ["work.read", "health.read"],
  fleetScope: "all",
};
const oidc = {
  issuer: "https://company.example.test",
  groupClaim: "groups",
  groupGrants: [grant, { ...grant, group: "readers", repositories: "all" }],
};

test("the mapping is read as it is written, in one order", () => {
  expect(readOidc(undefined, "front")).toBeUndefined();
  expect(readOidc(oidc, "both")).toEqual({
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
  expect(readOidc({ ...oidc, groupGrants: [] }, "both")?.groupGrants).toEqual(
    [],
  );
});

const mapped = (change: object) => ({
  ...oidc,
  groupGrants: [{ ...grant, ...change }],
});

test.each([
  ["work.merge", mapped({ capabilities: ["work.read", "work.merge"] })],
  ["fleet.admin", mapped({ capabilities: ["fleet.admin"] })],
  ["capabilities", mapped({ capabilities: ["work.write"] })],
  ["capabilities", mapped({ capabilities: [] })],
  ["fleetScope", mapped({ fleetScope: "team-scoped" })],
  ["group", mapped({ group: "" })],
  ["repositories", mapped({ repositories: ["Sample/Widgets"] })],
  ["repositories", mapped({ repositories: "every" })],
  ["groupGrants", { ...oidc, groupGrants: [grant, grant] }],
  ["groupGrants", { ...oidc, groupGrants: { engineering: grant } }],
  ["issuer", { ...oidc, issuer: "http://company.example.test" }],
  ["issuer", { ...oidc, issuer: "https://user@company.example.test" }],
  ["issuer", { ...oidc, issuer: "https://company.example.test?tenant=1" }],
  ["groupClaim", { ...oidc, groupClaim: "" }],
  ["unknown", { ...oidc, unknown: true }],
])("a mapping with a wrong %s is refused", (named, value) => {
  expect(() => readOidc(value, "both")).toThrow(named);
});

test.each(["front", "hub", undefined])(
  "people of a provider need the listeners of both, not %p",
  (authMode) => {
    expect(() => readOidc(oidc, authMode)).toThrow("authMode both");
  },
);
