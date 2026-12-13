/**
 * Parity for the audit schema's `workers` machine fields: every value the
 * worker parser refuses, the schema reports, and every value it reads, the
 * schema accepts. A constraint that spans entries, such as one model listed
 * in two families, is the parser's alone and asserted as such.
 */
import { expect, test } from "bun:test";
import { parseMachineConfigText } from "../../../dispatch/lib/machine-config.ts";
import { load } from "../../../shared/yaml.ts";
import { checkConfig, loadSchema } from "../scripts/lib/schema.ts";

const schema = loadSchema();
const families = schema.machineFields?.find(
  ({ path }) => path === "workers.model_families",
);
const roles = schema.machineFields?.find(
  ({ path }) => path === "workers.roles",
);

type NestedField = {
  type?: string;
  pattern?: string;
  nullable?: boolean;
  nonempty?: boolean;
  distinct?: boolean;
  items?: { type?: string; pattern?: string };
};

function nestedFields(field: typeof families): Record<string, NestedField> {
  const valuesType = field?.values_type;
  if (
    valuesType === undefined ||
    typeof valuesType === "string" ||
    !("fields" in valuesType) ||
    valuesType.fields === undefined
  )
    return {};
  return valuesType.fields as Record<string, NestedField>;
}

const ACCOUNTS = `credential_command: [/bin/true]
accounts:
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    max_per_account: 4
`;

/** What the audit reports and what the worker parser reads of the same `workers` text. */
function both(workers: string): { audited: boolean; parsed: boolean } {
  if (families === undefined || roles === undefined)
    throw new Error("the audit schema does not declare the workers fields");
  const document = load(`workers:\n${workers}`) as { workers: unknown };
  return {
    audited:
      checkConfig(
        { workers: document.workers },
        { ...schema, fields: [families, roles] },
      ).length === 0,
    parsed: parseMachineConfigText(
      `${ACCOUNTS}\nworkers:\n${workers}`,
      "dispatch.yaml",
    ).ok,
  };
}

test("declares the brief profile fields the worker parser reads", () => {
  const familyFields = nestedFields(families);
  const models = familyFields.models;
  expect(models?.type).toBe("list");
  expect(models?.nonempty).toBe(true);
  expect(models?.distinct).toBe(true);
  expect(models?.items?.type).toBe("string");
  const model = new RegExp(models?.items?.pattern ?? "(?!)");
  expect(model.test("small-a")).toBe(true);
  expect(model.test("bad model")).toBe(false);

  const familyProfile = new RegExp(familyFields.profile?.pattern ?? "(?!)");
  expect(familyProfile.test("/opt/jig/small.md")).toBe(true);
  expect(familyProfile.test("~/briefs/small.md")).toBe(true);
  expect(familyProfile.test("relative.md")).toBe(false);
  expect(families?.read_by).toEqual(["dispatch"]);
  expect(families?.since).toMatch(/^(next|\d+\.\d+\.\d+)$/);

  const roleProfileField = nestedFields(roles).profile;
  expect(roleProfileField?.nullable).toBe(true);
  const roleProfile = new RegExp(roleProfileField?.pattern ?? "(?!)");
  expect(roleProfile.test("/opt/jig/scout.md")).toBe(true);
  expect(roleProfile.test("~/briefs/scout.md")).toBe(true);
  expect(roleProfile.test("relative.md")).toBe(false);
  expect(roles?.read_by).toEqual(["dispatch"]);
});

test("the schema and the worker parser agree on invalid and valid values", () => {
  for (const workers of [
    "  model_families:\n    small: { models: [small-a], profile: /opt/jig/small.md }\n",
    "  model_families:\n    small: { models: [small-a], profile: ~/.jig/small.md }\n",
    "  roles:\n    scout: { account: router, model: small-a, profile: /opt/jig/scout.md }\n",
    "  roles:\n    scout: { account: router, profile: null }\n",
  ])
    expect({ workers, ...both(workers) }).toEqual({
      workers,
      audited: true,
      parsed: true,
    });

  for (const workers of [
    "  model_families:\n    small: { models: [small-a], profile: relative.md }\n",
    "  model_families:\n    small: { models: [small-a, small-a], profile: /opt/jig/small.md }\n",
    "  model_families:\n    small: { models: [], profile: /opt/jig/small.md }\n",
    "  model_families:\n    small: { models: [bad model], profile: /opt/jig/small.md }\n",
    "  model_families:\n    small: { profile: /opt/jig/small.md }\n",
    "  roles:\n    scout: { account: router, profile: relative.md }\n",
  ])
    expect({ workers, ...both(workers) }).toEqual({
      workers,
      audited: false,
      parsed: false,
    });

  // A model listed in two families spans both entries: the parser refuses it,
  // and the schema, which checks each entry alone, cannot see it.
  expect(
    both(
      "  model_families:\n" +
        "    first: { models: [shared], profile: /opt/jig/first.md }\n" +
        "    second: { models: [shared], profile: /opt/jig/second.md }\n",
    ),
  ).toEqual({ audited: true, parsed: false });
});
