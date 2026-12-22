import { expect, test } from "bun:test";
import {
  SCREEN,
  SITE,
  STORES,
} from "../../../../plugin/shared/__tests__/tracker/jira-facet-fixtures.ts";
import { JIG_TAXONOMY } from "../../../../plugin/shared/__tests__/tracker/github-fixtures.ts";
import {
  type Call,
  type Overlay,
  issue,
  jira,
  page,
  routes,
  writes,
} from "../../../../plugin/shared/__tests__/tracker/jira-fixtures.ts";
import { checkedTracker } from "../../../../packages/harness/src/shared/tracker/facets/complete.ts";
import { fileDeferred } from "../../../../packages/harness/src/skills/resolve-review-comments/file-deferred.ts";
import { withDeferredEntry } from "../../../../packages/harness/src/shared/review-threads/deferred-section.ts";
import { fakeForge, PR_URL } from "./deferred-forge.ts";

async function file(hasSize: boolean, size?: string, stores: Overlay = STORES) {
  let fields: Record<string, unknown> = {};
  const live = () =>
    issue({
      key: "ENG-1",
      type: "Bug",
      status: "Backlog",
      fields: { ...fields, priority: { name: "High" } },
    });
  const { t, client, calls } = jira(
    routes({
      ...SITE,
      "GET issueLinkType": {
        issueLinkTypes: ["Blocks", "Relates", "Duplicate"].map((name, i) => ({
          name,
          id: String(i + 1),
          inward: name,
          outward: name,
        })),
      },
      "GET issue/createmeta/ENG/issuetypes/t1": hasSize
        ? SCREEN
        : {
            ...SCREEN,
            fields: SCREEN.fields.filter(
              (f) => f.fieldId !== "customfield_10050",
            ),
          },
      "POST issue": (call: Call) => {
        fields = call.body.fields as Record<string, unknown>;
        return { id: "1", key: "ENG-1" };
      },
      "GET issue/ENG-1": live,
      "POST search/jql": () => (fields.description ? page(live()) : page()),
      "GET issue/ENG-1/editmeta": { fields: { summary: {} } },
    }),
    stores,
  );
  const forge = fakeForge(
    withDeferredEntry("", {
      source: `${PR_URL}#discussion_r1`,
      type: "bug",
      severity: "high",
      category: "correctness",
      finding: "A finding",
      reason: "Needs a separate refactor",
      ...(size === undefined ? {} : { size }),
    }).body,
  );
  const original = forge.state.body;
  const run = () =>
    fileDeferred(forge, checkedTracker(t, client.facets, null), "42", {
      label: "pr-followup",
      facets: client.facets,
    });
  const result = await run();
  return {
    result,
    fields,
    calls,
    retry: () => {
      forge.state.body = original;
      return run();
    },
  };
}

test("a deferred bug settles without trying to repair a default size absent from its create screen", async () => {
  const { result, fields, calls } = await file(false);
  expect(result.why).toBeNull();
  expect(result.filed).toMatchObject([{ key: "ENG-1" }]);
  expect(fields).not.toHaveProperty("customfield_10050");
  expect(writes(calls)).toEqual(["POST issue"]);
});

test("an unavailable screen omits a default absent from the configured size vocabulary", async () => {
  const stores: Overlay = {
    ...STORES,
    issue_tracker: {
      facets: {
        type: { store: "native", values: { feature: "Story" } },
        size: {
          store: "field",
          field: "Size",
          values: { xs: "XS", medium: "M", large: "L", xl: "XL" },
        },
      },
    },
  };
  const { result, fields, calls } = await file(false, undefined, stores);
  expect(result.why).toBeNull();
  expect(result.filed).toMatchObject([{ key: "ENG-1" }]);
  expect(fields).not.toHaveProperty("customfield_10050");
  expect(writes(calls)).toEqual(["POST issue"]);
});

test("a default outside the size taxonomy leaves only that entry to a person", async () => {
  const stores: Overlay = {
    issue_tracker: {
      facets: {
        type: { store: "native", values: { feature: "Story" } },
        size: {
          store: "field",
          field: "Size",
          values: { xs: "XS", medium: "M", large: "L", xl: "XL" },
        },
      },
    },
    taxonomy: {
      ...JIG_TAXONOMY,
      sizes: (JIG_TAXONOMY.sizes ?? []).filter((v) => v !== "small"),
    },
  };
  const { result, calls } = await file(true, undefined, stores);
  expect(result.why).toBeNull();
  expect(result.forPerson).toMatchObject([
    { why: expect.stringContaining("its size 'small' is no size") },
  ]);
  expect(writes(calls)).toEqual([]);
});

test("a deferred bug defaults to small where the field is available", async () => {
  const { result, fields } = await file(true);
  expect(result.why).toBeNull();
  expect(result.filed).toMatchObject([{ key: "ENG-1" }]);
  expect(fields.customfield_10050).toEqual({ value: "S" });
});

test("an explicit small size still needs a field on the bug screen", async () => {
  const { result, calls } = await file(false, "small");
  expect(result.why).toContain("not on the create screen of Bug");
  expect(writes(calls)).toEqual([]);
});

test("retrying a filed finding respects the existing batch's edit screen", async () => {
  const { retry, calls } = await file(false);
  const result = await retry();
  expect(result.why).toBeNull();
  expect(result.filed).toMatchObject([{ key: "ENG-1", reused: true }]);
  expect(writes(calls)).toEqual(["POST issue"]);
});
