import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { parseTrackerConfig } from "../../tracker/config.ts";
import { PRIORITIES } from "../../tracker/facets/facet-values.ts";
import { gitHubModel } from "../../tracker/github/model.ts";
import { jira, routes } from "./jira-fixtures.ts";

describe("Tracker contract priority numbers", () => {
  const high = PRIORITIES.high;
  const original = high.number;
  const contractHigh = 7;

  beforeEach(() => {
    Object.defineProperty(high, "number", { value: contractHigh });
  });

  afterEach(() => {
    Object.defineProperty(high, "number", { value: original });
  });

  it("uses the contract number for GitHub priority labels", () => {
    const { states, github } = parseTrackerConfig({});
    const model = gitHubModel(states, github);
    const label = "priority: high";
    expect([
      model.priorityOf([label]),
      model.priorityLabel(contractHigh),
    ]).toEqual([contractHigh, label]);
  });

  it("uses the contract number for Jira priority names", () => {
    const {
      client: { model },
    } = jira(routes({}));
    expect([
      model.priorityOf("High"),
      model.priorityName(contractHigh),
    ]).toEqual([contractHigh, "High"]);
  });
});
