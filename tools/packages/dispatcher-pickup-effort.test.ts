import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { writeFileSync } from "node:fs";
import { openExecutionHost } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";

const SLOW = 90_000;

describe.skipIf(skipsIsolation("pickup effort"))(
  "hosted pickup routing",
  () => {
    let suite: Suite;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
    }, SLOW);
    afterAll(() => suite?.stop());
    beforeEach(() =>
      planAgent(suite, {
        files: {},
        stdout: USAGE_LINE,
        stays: "until signalled",
      }),
    );

    test.each([
      { tier: "standard", sizeRules: "", runner: "general" },
      {
        tier: "simple",
        sizeRules: "  pickup_tiers_by_size: {xs: simple}\n",
        runner: "quick",
      },
    ])(
      "routes an Effort XS bug to $tier using the offered base's settings",
      async ({ tier, sizeRules, runner }) => {
        const trackerYaml =
          "issue_tracker:\n  facets:\n    type: {store: native}\n    size: {store: field, field: Effort}\n";
        const taxonomy =
          "version: 1\ntypes: [{id: bug}]\nstatuses: [{id: todo}]\ngroups: [{id: size, labels: [{id: xs}]}]\n";
        await using world = await openExecutionHost(suite, `effort-${tier}`, {
          ".config/jig.yaml": `${trackerYaml}routing:\n  complex_flags: []\n${sizeRules}`,
          "label-taxonomy.yaml": taxonomy,
        });
        world.setIssue({ type: { name: "Bug" }, labels: [] });
        const fields = world.path("fields.json");
        writeFileSync(
          fields,
          JSON.stringify([
            {
              issue_field_name: "Effort",
              single_select_option: { name: "XS" },
            },
          ]),
        );
        writeFileSync(
          world.path("gh.sh"),
          `case "$last" in */issue-field-values?*) exec /bin/cat '${fields}';; esac\n`,
        );
        const overlay = world.path("other.yaml");
        writeFileSync(
          overlay,
          `${trackerYaml}routing:\n  types: {bug: {tier: complex}}\n`,
        );
        world.configure(
          {},
          {
            runners: [
              { name: "quick", slots: 1, tiers: ["simple"] },
              { name: "general", slots: 1 },
            ],
          },
        );
        const loop = world.start({
          JIG_OVERLAY: overlay,
          JIG__ROUTING__PICKUP_TIERS_BY_SIZE__XS: "complex",
        });
        await loop.event("following");
        await world.offer();
        expect(await loop.event("started")).toMatchObject({
          runner,
          reason: expect.stringContaining(`for ${tier} pickup`),
        });
        expect(await Bun.file(world.path("gh.log")).text()).toContain(
          "issue-field-values",
        );
      },
      SLOW,
    );
  },
);
