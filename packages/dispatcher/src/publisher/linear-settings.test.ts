// Scope: which repositories a host may publish a Linear team's work in, for a
// team with one repository and for one whose issues go to several by label.
import { expect, test } from "bun:test";
import { linearRoute } from "./linear.ts";
import { linearSettings } from "./linear-settings.ts";

const ORG = "3d1c6f3e-0f0b-4a1e-9a55-6f0c1f0f8a11";
const APP = "acme/app";
const DOCS = "acme/docs";
const CONFIGURED = [APP, DOCS, "acme/other"];

const settingsOf = (repository: unknown) =>
  linearSettings(
    {
      [ORG]: { tokenFile: "/nonexistent", teams: { team: { repository } } },
    },
    CONFIGURED,
  );
const routeTo = (repository: unknown, repo: string) =>
  linearRoute(settingsOf(repository), `issue:${ORG}:team:item`, repo);

test("a team by label is published in each of its repositories, and in no other", () => {
  const labelled = { default: APP, byLabel: { app: APP, docs: DOCS } };
  for (const repo of [APP, DOCS])
    expect(routeTo(labelled, repo)).toHaveProperty("route");
  expect(routeTo(labelled, "acme/other")).toMatchObject({
    code: "linear-team-mismatch",
    detail: "Linear team team maps to acme/app, acme/docs, not acme/other",
  });
});

test("a team with one repository keeps its form", () => {
  expect(routeTo(APP, APP)).toHaveProperty("route");
  expect(routeTo(APP, DOCS)).toMatchObject({ code: "linear-team-mismatch" });
});

test.each([
  {},
  { default: APP },
  { byLabel: {} },
  { byLabel: { docs: "acme/unknown" } },
  { default: "acme/unknown", byLabel: { docs: DOCS } },
  { byLabel: { docs: DOCS }, more: APP },
  { byLabel: [DOCS] },
  7,
])("a mapping that names no configured repository is refused: %j", (wrong) => {
  expect(() => settingsOf(wrong)).toThrow("linear.teams.repository");
});
