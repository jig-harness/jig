import { describe, expect, test } from "bun:test";
import { deriveRoute } from "../../../packages/harness/src/skills/do-item/determine_route.ts";
import { parseRouting } from "../../../plugin/shared/pickup/routing.ts";
import { parseWorkTypes } from "../../../plugin/shared/pickup/work-types.ts";
import { choiceOf, type Issue, KINDS, REASONS, SIZES } from "./model-choice.ts";

const config = { routing: {} };
const rules = parseRouting(config, parseWorkTypes(config));

/** The route Jig's own rules derive for the issue, with their defaults. */
const routeOf = ({ kind, size, sensitive, review }: Issue) =>
  deriveRoute(
    {
      agent: "general-purpose",
      type: kind,
      labels: sensitive ? ["has-migration"] : [],
      sizes: [size.toLowerCase()],
      catalog: {
        flags: ["has-migration"],
        reviews: review ? [{ area: "payments", skills: ["review"] }] : [],
      },
      hitl: "hitl",
      knownSizes: ["xs", "s", "m", "l", "xl"],
      batchSizes: ["xs", "s", "m"],
      runtime: "claude-code",
    },
    rules,
  );

const ISSUES: Issue[] = KINDS.flatMap(({ id: kind }) =>
  SIZES.flatMap((size) =>
    [false, true].flatMap((sensitive) =>
      [false, true].map((review) => ({ kind, size, sensitive, review })),
    ),
  ),
);

describe("the figure that chooses a model", () => {
  test("gives every issue the level and the effort Jig's rules give it", () => {
    const shown = ISSUES.map((issue) => {
      const { level, effort } = choiceOf(issue);
      return { ...issue, level, effort };
    });
    const derived = ISSUES.map((issue) => {
      const { tier, effort } = routeOf(issue);
      return { ...issue, level: tier, effort };
    });
    expect(shown).toEqual(derived);
  });
  test("has a use for every reason it can give", () => {
    const given = new Set(ISSUES.map((issue) => choiceOf(issue).reason));
    expect([...given].sort()).toEqual(
      (Object.keys(REASONS) as (keyof typeof REASONS)[]).sort(),
    );
  });
});
