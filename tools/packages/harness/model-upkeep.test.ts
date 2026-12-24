import { describe, expect, test } from "bun:test";
import {
  type Observation,
  type ModelReference,
  checkModels,
} from "../../../packages/harness/src/models/upkeep/check.ts";

const configured: ModelReference = {
  maker: "Example",
  supplier: "example",
  model: "sample-1",
};

function observation(
  on: string,
  models: Observation["models"],
  status: Observation["status"] = "fresh",
): Observation {
  return {
    source: "https://example.com/models",
    maker: configured.maker,
    supplier: configured.supplier,
    coverage: "model-list",
    status,
    observedOn: on,
    models,
  };
}

const retires = { model: configured.model, retiresOn: "2027-01-23" };

describe("daily model upkeep", () => {
  test("warns exactly 30 UTC calendar days before shutdown and deduplicates it", () => {
    const current = [observation("2026-12-23", [retires])];
    const early = checkModels("2026-12-23", [configured], current);
    expect(early.warnings).toEqual([]);

    const onTime = checkModels("2026-12-24", [configured], current, early);
    expect(onTime.warnings).toMatchObject([
      { ...configured, retiresOn: "2027-01-23", observedOn: "2026-12-23" },
    ]);
    const repeated = checkModels("2026-12-25", [configured], current, onTime);
    expect(repeated.warnings).toEqual([]);
  });

  test("warns on discovery inside the window and reconciles a changed date", () => {
    const first = checkModels(
      "2026-12-29",
      [configured],
      [observation("2026-12-29", [retires])],
    );
    const changed = checkModels(
      "2026-12-30",
      [configured],
      [observation("2026-12-30", [{ ...retires, retiresOn: "2027-01-15" }])],
      first,
    );
    expect(first.warnings).toHaveLength(1);
    expect(changed.warnings).toMatchObject([
      { ...configured, retiresOn: "2027-01-15", observedOn: "2026-12-30" },
    ]);
  });

  test("distinguishes additions and disappearance from dated retirement", () => {
    const first = checkModels(
      "2026-12-30",
      [configured],
      [observation("2026-12-30", [{ model: configured.model }])],
    );
    const next = checkModels(
      "2026-12-31",
      [configured],
      [observation("2026-12-31", [{ model: "sample-2" }])],
      first,
    );
    expect(next.warnings).toEqual([]);
    expect(next.changes).toMatchObject([
      { kind: "added", model: "sample-2" },
      { kind: "disappeared-undated", model: "sample-1" },
    ]);
  });

  test("source failure supplies explicit coverage and never yields a warning", () => {
    const result = checkModels(
      "2026-12-29",
      [configured],
      [
        observation("2026-12-23", [retires], "stale"),
        {
          ...observation("2026-12-29", [], "unavailable"),
          source: "https://example.com/notices",
        },
      ],
    );
    expect(result.coverage.map(({ status }) => status)).toEqual([
      "stale",
      "unavailable",
    ]);
    expect(result.warnings).toEqual([]);
    expect(result.changes).toEqual([]);
  });

  test("a supplier shutdown does not warn for the same ID at another supplier", () => {
    const result = checkModels(
      "2026-12-29",
      [{ ...configured, supplier: "other" }],
      [observation("2026-12-29", [retires])],
    );
    expect(result.warnings).toEqual([]);
  });
});

test("publisher evidence identifies an exact configured model with an unknown maker", () => {
  const result = checkModels(
    "2026-12-29",
    [{ ...configured, maker: "Unknown" }],
    [observation("2026-12-29", [retires])],
  );
  expect(result.warnings).toMatchObject([
    { ...configured, retiresOn: "2027-01-23" },
  ]);
  expect(result.missing).toEqual([]);
});

test("a current notice stays deduplicated when its model is temporarily out of the selected inventory", () => {
  const sources = [observation("2026-12-29", [retires])];
  const first = checkModels("2026-12-29", [configured], sources);
  const withoutRunner = checkModels("2026-12-29", [], sources, first);
  const withRunner = checkModels(
    "2026-12-29",
    [configured],
    sources,
    withoutRunner,
  );
  expect(first.warnings).toHaveLength(1);
  expect(withoutRunner.warnings).toEqual([]);
  expect(withRunner.warnings).toEqual([]);
});

test("a withdrawal clears a warning and reannouncement of the same date warns again", () => {
  const sources = [observation("2026-12-29", [retires])];
  const first = checkModels("2026-12-29", [configured], sources);
  const withdrawn = checkModels(
    "2026-12-30",
    [configured],
    [observation("2026-12-30", [])],
    first,
  );
  const restored = checkModels(
    "2026-12-31",
    [configured],
    [observation("2026-12-31", [retires])],
    withdrawn,
  );
  expect(withdrawn.retirements).toEqual([]);
  expect(withdrawn.warned).toEqual([]);
  expect(restored.warnings).toMatchObject([
    { ...configured, retiresOn: "2027-01-23" },
  ]);
});

test("an incomplete notice source cannot withdraw a previously observed date by omission", () => {
  const seen = {
    ...observation("2026-12-29", [retires]),
    coverage: "lifecycle",
    partial: true,
  } as const;
  const first = checkModels("2026-12-29", [configured], [seen]);
  const next = checkModels(
    "2026-12-30",
    [configured],
    [{ ...seen, observedOn: "2026-12-30", models: [] }],
    first,
  );
  expect(next.warned).toEqual(first.warned);
  expect(next.warnings).toEqual([]);
});

test("a region-specific date is evidence without a supplier-wide warning", () => {
  const result = checkModels(
    "2026-12-29",
    [configured],
    [
      observation("2026-12-29", [
        { ...retires, retirementScope: "Example region only" },
      ]),
    ],
  );
  expect(result.warnings).toEqual([]);
  expect(result.retirements).toEqual([]);
});
