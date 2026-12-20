import { expect, test } from "bun:test";
import { machineStages } from "../../../dispatch/lib/account-stages.ts";
import { loadSchema } from "../scripts/lib/schema.ts";

test("the machine schema and dispatcher admit epic acceptance as a repository stage", () => {
  const repositories = loadSchema().machineFields?.find(
    ({ path }) => path === "repositories",
  );
  expect(repositories).toMatchObject({
    type: "list",
    items: {
      fields: {
        stages: {
          type: "list",
          items: {
            type: "enum",
            values: expect.arrayContaining(["epic-accept"]),
          },
        },
      },
    },
    default: [],
    read_by: ["dispatch"],
  });
  expect(machineStages(["epic-accept"], "repositories[0].stages")).toEqual({
    ok: true,
    value: ["epic-accept"],
  });
});
