import { describe, expect, test } from "bun:test";
import {
  type RegistryLocation,
  resolveRegistryLocation,
} from "../registry-location.ts";
import { refused } from "./fixtures.ts";

const CONVENTION: RegistryLocation = {
  forgeId: "forge-1",
  owner: "example-owner",
  ownerId: "owner-1",
  repository: ".jig-hub-authority",
  branch: "main",
  trackerInstanceIds: [],
  provenance: "forge-convention",
};
const PROPERTY: RegistryLocation = {
  ...CONVENTION,
  repository: "authority-registry",
  trackerInstanceIds: ["tracker-1", "tracker-2"],
  provenance: "forge-property",
};
const OPERATOR: RegistryLocation = {
  ...PROPERTY,
  provenance: "operator-config",
};

describe("registry discovery never trusts the checkout", () => {
  test("a location read from the checkout alone is refused", () => {
    expect(
      resolveRegistryLocation({
        candidates: [{ ...CONVENTION, provenance: "checkout" }],
      }),
    ).toMatchObject({ status: 403, code: "authority-unverified" });
  });

  test("no candidate at all is refused", () => {
    expect(resolveRegistryLocation({ candidates: [] })).toMatchObject({
      status: 403,
      code: "authority-unverified",
    });
  });

  test("a checkout candidate beside a trusted one is ignored", () => {
    expect(
      resolveRegistryLocation({
        candidates: [
          { ...PROPERTY, repository: "elsewhere", provenance: "checkout" },
          CONVENTION,
        ],
      }),
    ).toEqual(CONVENTION);
  });

  test("operator configuration takes precedence over the forge property, and the property over the convention", () => {
    expect(
      resolveRegistryLocation({ candidates: [PROPERTY, OPERATOR] }),
    ).toEqual(OPERATOR);
    expect(resolveRegistryLocation({ candidates: [PROPERTY] })).toEqual(
      PROPERTY,
    );
    expect(resolveRegistryLocation({ candidates: [CONVENTION] })).toEqual(
      CONVENTION,
    );
  });

  test("two trusted candidates that disagree are refused", () => {
    for (const candidates of [
      [CONVENTION, PROPERTY],
      [OPERATOR, { ...OPERATOR, branch: "other" }],
      [OPERATOR, { ...CONVENTION, forgeId: "forge-2" }],
      [OPERATOR, { ...PROPERTY, ownerId: "owner-2" }],
      [OPERATOR, { ...PROPERTY, trackerInstanceIds: ["tracker-1"] }],
      [OPERATOR, { ...PROPERTY, trackerInstanceIds: [] }],
    ])
      expect(resolveRegistryLocation({ candidates })).toMatchObject(
        refused("registry-ambiguous"),
      );
  });

  test("only operator configuration or a forge property can name a registry for tracker instances", () => {
    expect(
      resolveRegistryLocation({
        candidates: [{ ...CONVENTION, trackerInstanceIds: ["tracker-1"] }],
      }),
    ).toMatchObject(refused("registry-location-invalid"));
    expect(resolveRegistryLocation({ candidates: [PROPERTY] })).toEqual(
      PROPERTY,
    );
    expect(resolveRegistryLocation({ candidates: [OPERATOR] })).toEqual(
      OPERATOR,
    );
  });

  test("the tracker instances a registry holds are a set: their order does not matter", () => {
    const reordered = {
      ...PROPERTY,
      trackerInstanceIds: ["tracker-2", "tracker-1"],
    };
    expect(
      resolveRegistryLocation({ candidates: [OPERATOR, reordered] }),
    ).toEqual(OPERATOR);
  });

  test("the answer is a copy: a later change to a candidate cannot widen it", () => {
    const candidate = { ...OPERATOR, trackerInstanceIds: ["tracker-1"] };
    const location = resolveRegistryLocation({ candidates: [candidate] });
    candidate.trackerInstanceIds.push("tracker-9");
    expect(location).toMatchObject({ trackerInstanceIds: ["tracker-1"] });
  });

  test("a convention candidate that names another repository, or an invalid field, is refused", () => {
    for (const candidate of [
      { ...CONVENTION, repository: "not-the-convention" },
      { ...OPERATOR, branch: "" },
      { ...OPERATOR, branch: "main~1" },
      { ...OPERATOR, owner: "a/b" },
      { ...OPERATOR, ownerId: "" },
      { ...OPERATOR, ownerId: "a/../b" },
      { ...OPERATOR, trackerInstanceIds: "tracker-1" as unknown as string[] },
      { ...OPERATOR, trackerInstanceIds: ["tracker-1", ""] },
      { ...OPERATOR, trackerInstanceIds: ["tracker\u0000"] },
      { ...OPERATOR, trackerInstanceIds: ["tracker-1", "tracker-1"] },
    ])
      expect(
        resolveRegistryLocation({ candidates: [candidate] }),
      ).toMatchObject(refused("registry-location-invalid"));
  });
});
