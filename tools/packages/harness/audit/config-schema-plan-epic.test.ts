/** The `plan_epic.scope` fields of the audit's configuration schema agree with the values the planner reads. */
import { describe, expect, it } from "bun:test";
import {
  SCOPE_CANDIDATES,
  SCOPE_DESTINATIONS,
  SCOPE_FOLLOW_UP_TYPES,
  SCOPE_SIGNS,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import { loadSchema } from "../../../../packages/harness/src/skills/audit/lib/schema.ts";

const schema = loadSchema();
const field = (path: string) => schema.fields.find((f) => f.path === path);

describe("plan_epic.scope in the configuration schema", () => {
  it("lists the values the planner accepts", () => {
    expect(field("plan_epic.scope.candidates")?.values).toEqual([
      ...SCOPE_CANDIDATES,
    ]);
    expect(field("plan_epic.scope.destination")?.values).toEqual([
      ...SCOPE_DESTINATIONS,
    ]);
    expect(field("plan_epic.scope.signs")?.values).toEqual([...SCOPE_SIGNS]);
    expect(field("plan_epic.scope.follow_up_type")?.one_of).toEqual([
      { type: "enum", values: [...SCOPE_FOLLOW_UP_TYPES] },
      { type: "map", values_type: "string" },
    ]);
  });
});
