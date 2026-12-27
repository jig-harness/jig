import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLedgerPath } from "../../../plugin/shared/outbound/ledger.ts";
import {
  PUBLISHERS,
  type Publisher,
} from "../../../packages/harness/src/models/upkeep/publishers.ts";
import { observePublisher } from "../../../packages/harness/src/models/upkeep/read.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const isolatedPublisher: typeof observePublisher = (...args) => {
  const home = mkdtempSync(join(tmpdir(), "jig-publisher-fixture-"));
  scratch.push(home);
  return withLedgerPath(join(home, "budget.sqlite"), () =>
    observePublisher(...args),
  );
};

function source(supplier: string, coverage: Publisher["coverage"]): Publisher {
  const match = PUBLISHERS.find(
    (each) => each.supplier === supplier && each.coverage === coverage,
  );
  if (!match) throw new Error(`no ${coverage} publisher for ${supplier}`);
  return match;
}

const openai = source("openai", "lifecycle");
const content = [
  "## Upcoming deprecations",
  "| Shutdown date | Affected model | Status | Recommended replacement | Notice date |",
  "| --- | --- | --- | --- | --- |",
  "| **Jan 23, 2027** | `example-old` | Deprecated | `example-new` | Oct 1, 2026 |",
].join("\n");

test("exact shutdown rows ignore notice dates, suggested replacements and tentative dates", () => {
  expect(openai.parse(content)).toEqual([
    { model: "example-old", retiresOn: "2027-01-23" },
  ]);
  expect(
    source("anthropic", "lifecycle").parse(
      [
        "## Model status",
        "| API model name | Current state | Deprecated | Tentative retirement date |",
        "| --- | --- | --- | --- |",
        "| claude-example-1 | Active | N/A | Not sooner than January 23, 2027 |",
        "| claude-example-2 | Deprecated | December 23, 2026 | January 23, 2027 |",
      ].join("\n"),
    ),
  ).toEqual([
    { model: "claude-example-1" },
    { model: "claude-example-2", retiresOn: "2027-01-23" },
  ]);
});

test("supplier models retain their provider ID and exact maker", () => {
  expect(
    source("opencode-go", "model-list").parse(
      JSON.stringify({
        data: [{ id: "glm-example", canonical_id: "zhipuai/glm-example" }],
      }),
    ),
  ).toEqual([{ model: "opencode-go/glm-example", maker: "Z.ai" }]);
});

test("reuses daily evidence, revalidates with its validator and keeps stale evidence on failure", async () => {
  const dates = ["2026-12-24", "2026-12-25", "2026-12-26"] as const;
  const bodies = [
    new Response(content, { headers: { etag: '"fixture"' } }),
    new Response(null, { status: 304 }),
    new Response(null, { status: 503 }),
  ];
  const validators: (string | null)[] = [];
  const fixture = (async (_input: unknown, options?: RequestInit) => {
    validators.push(new Headers(options?.headers).get("If-None-Match"));
    return bodies.shift() ?? new Response(null, { status: 500 });
  }) as unknown as typeof fetch;
  const first = await isolatedPublisher(openai, dates[0], undefined, fixture);
  const same = await isolatedPublisher(openai, dates[0], first, fixture);
  const second = await isolatedPublisher(openai, dates[1], same, fixture);
  const stale = await isolatedPublisher(openai, dates[2], second, fixture);
  expect(validators).toEqual([null, '"fixture"', '"fixture"']);
  expect(same).toEqual(first);
  expect(second.observation).toMatchObject({
    status: "fresh",
    observedOn: dates[1],
  });
  expect(stale.observation).toMatchObject({
    status: "stale",
    observedOn: dates[1],
    failure: "server-fault",
    models: [{ model: "example-old", retiresOn: "2027-01-23" }],
  });
});

test("an unrecognized page or an oversized response cannot become a fresh list", async () => {
  const malformed = (async () =>
    new Response("<html>sign in</html>")) as unknown as typeof fetch;
  const tooBig = (async () =>
    new Response(" ".repeat(1_100_000))) as unknown as typeof fetch;
  for (const [fixture, failure] of [
    [malformed, "invalid"],
    [tooBig, "too-costly"],
  ] as const) {
    const result = await isolatedPublisher(
      openai,
      "2026-12-24",
      undefined,
      fixture,
    );
    expect(result.observation).toMatchObject({
      status: "unavailable",
      observedOn: null,
      models: [],
      failure,
    });
  }
});

test("a recognized empty lifecycle table can replace the last dated notice", async () => {
  const prior = await isolatedPublisher(
    openai,
    "2026-12-24",
    undefined,
    (async () => new Response(content)) as unknown as typeof fetch,
  );
  const emptyTable = content.split("\n").slice(0, 3).join("\n");
  const next = await isolatedPublisher(
    openai,
    "2026-12-25",
    prior,
    (async () => new Response(emptyTable)) as unknown as typeof fetch,
  );
  expect(next.observation).toMatchObject({
    status: "fresh",
    observedOn: "2026-12-25",
    models: [],
  });
});

test("Gemini can state an exact date alongside provisional dates", () => {
  const gemini = source("gemini-api", "lifecycle");
  const page = [
    "> The **shutdown dates listed in the table indicate the *earliest possible\n> dates***.",
    "<table><tr><th>Model</th><th>Shutdown date</th></tr>",
    "<tr><td>`gemini-fixture-1`</td><td>January 10, 2027</td></tr>",
    "<tr><td>`gemini-fixture-2`</td><td>Confirmed: January 11, 2027</td></tr></table>",
  ].join("\n");
  expect(gemini.parse(page)).toEqual([
    { model: "gemini-fixture-1" },
    { model: "gemini-fixture-2", retiresOn: "2027-01-11" },
  ]);
});

test("one lifecycle response keeps competing dates and unrelated notices", async () => {
  const response =
    content +
    "\n" +
    "| Jan 25, 2027 | `example-old` | Deprecated | `example-new` | Oct 1, 2026 |\n" +
    "| Jan 19, 2027 | `example-third` | Deprecated | `example-new` | Oct 1, 2026 |";
  const written = await isolatedPublisher(
    openai,
    "2026-12-24",
    undefined,
    (async () => new Response(response)) as unknown as typeof fetch,
  );
  expect(written.observation).toMatchObject({
    status: "fresh",
    models: [
      { model: "example-old", retiresOn: "2027-01-23" },
      { model: "example-old", retiresOn: "2027-01-25" },
      { model: "example-third", retiresOn: "2027-01-19" },
    ],
  });
});

test("HTML model lists ignore examples and old rows inside comments", () => {
  const page = [
    "<!-- <table><tr><td>MODEL</td><td>deepseek-old-example</td></tr></table> -->",
    "<table><tr><td>MODEL</td><td><code>deepseek-current</code></td></tr></table>",
  ].join("\n");
  expect(source("deepseek", "model-list").parse(page)).toEqual([
    { model: "deepseek-current" },
  ]);
});

test("an unrecognized notice row leaves the last dated reading stale", async () => {
  const prior = await isolatedPublisher(
    openai,
    "2026-12-24",
    undefined,
    (async () => new Response(content)) as unknown as typeof fetch,
  );
  const changedLayout = content.replace(
    "`example-old`",
    "**example old name**",
  );
  const next = await isolatedPublisher(
    openai,
    "2026-12-25",
    prior,
    (async () => new Response(changedLayout)) as unknown as typeof fetch,
  );
  expect(next.observation).toMatchObject({
    status: "stale",
    observedOn: "2026-12-24",
    models: [{ model: "example-old", retiresOn: "2027-01-23" }],
  });
});

test("lifecycle language drift does not look like a DeepSeek withdrawal or a firm Gemini date", () => {
  expect(
    source("deepseek", "lifecycle").parse(
      [
        "<title>Change Log</title><h2>Date: 2026-12-24</h2>",
        "<p>The old API model <code>example-old</code> will shut down in January.</p>",
      ].join("\n"),
    ),
  ).toBeNull();
  const gemini = source("gemini-api", "lifecycle");
  expect(
    gemini.parse(
      [
        "Shutdown dates are the earliest possible dates.",
        "<table><tr><th>Model</th><th>Shutdown date</th></tr>",
        "<tr><td>`gemini-fixture-1`</td><td>January 10, 2027</td></tr></table>",
      ].join("\n"),
    ),
  ).toEqual([{ model: "gemini-fixture-1" }]);
});

test("Gemini reads the shutdown heading after a table grouping row", () => {
  const gemini = source("gemini-api", "lifecycle");
  const page = [
    "<table><tr><th>Model</th><th>Shutdown date</th></tr>",
    "<tr><td>gemini-fixture-1</td><td>January 10, 2027</td></tr></table>",
    '<table><tr><th colspan="2">Next generation</th></tr>',
    "<tr><th>Model</th><th>Shutdown date</th></tr>",
    "<tr><td>gemini-fixture-2</td><td>February 11, 2027</td></tr></table>",
  ].join("\n");
  expect(gemini.parse(page)).toEqual([
    { model: "gemini-fixture-1", retiresOn: "2027-01-10" },
    { model: "gemini-fixture-2", retiresOn: "2027-02-11" },
  ]);
});

test("Gemini refuses mixed headings instead of losing preceding notices", () => {
  const gemini = source("gemini-api", "lifecycle");
  const previous = [
    "<tr><th>Model</th><th>Retirement date</th></tr>",
    "<tr><td>gemini-fixture-1</td><td>January 10, 2027</td></tr>",
  ].join("\n");
  const current = [
    "<tr><th>Model</th><th>Shutdown date</th></tr>",
    "<tr><td>gemini-fixture-2</td><td>February 11, 2027</td></tr>",
  ].join("\n");
  for (const boundary of ["", "</table><table>"]) {
    expect(
      gemini.parse(`<table>${previous}${boundary}${current}</table>`),
    ).toBeNull();
  }
});

test("Gemini distinguishes an unannounced shutdown from an unknown date format", () => {
  const gemini = source("gemini-api", "lifecycle");
  const table = (date: string) =>
    "<table><tr><th>Model</th><th>Shutdown date</th></tr>" +
    `<tr><td>gemini-fixture-1</td><td>${date}</td></tr></table>`;
  expect(gemini.parse(table("No shutdown date announced"))).toEqual([
    { model: "gemini-fixture-1" },
  ]);
  expect(gemini.parse(table("11 February 2027"))).toBeNull();
});

test("Alibaba retains a regional date without treating it as a supplier-wide shutdown", () => {
  const page = [
    "## Models scheduled for retirement",
    "| Date | Model IDs |",
    "| --- | --- |",
    '| <span className="retirement-date">January 19, 2027</span> | qwen-fixture-1, qwen-fixture-2 (US deployment mode in US East (Virginia) only) |',
  ].join("\n");
  expect(source("alibaba", "lifecycle").parse(page)).toEqual([
    { model: "qwen-fixture-1", retiresOn: "2027-01-19" },
    {
      model: "qwen-fixture-2",
      retiresOn: "2027-01-19",
      retirementScope: "US deployment mode in US East (Virginia) only",
    },
  ]);
});

test("an interrupted lifecycle table cannot hide another notice", () => {
  const nextRow =
    "| Jan 25, 2027 | `example-next` | Deprecated | `example-new` | Oct 1, 2026 |";
  expect(openai.parse(`${content}\n\n${nextRow}`)).toBeNull();
  expect(openai.parse(`${content}\n  ${nextRow}`)).toMatchObject([
    { model: "example-old", retiresOn: "2027-01-23" },
    { model: "example-next", retiresOn: "2027-01-25" },
  ]);
});

test("Gemini handles plain IDs and detects an unrecognized companion row", () => {
  const gemini = source("gemini-api", "lifecycle");
  const start =
    "<table><tr><th>Model</th><th>Shutdown date</th></tr>" +
    "<tr><td>`gemini-fixture-1`</td><td>January 10, 2027</td></tr>";
  expect(
    gemini.parse(
      start +
        "<tr><td>gemini-fixture-2</td><td>January 11, 2027</td></tr></table>",
    ),
  ).toMatchObject([
    { model: "gemini-fixture-1", retiresOn: "2027-01-10" },
    { model: "gemini-fixture-2", retiresOn: "2027-01-11" },
  ]);
  expect(
    gemini.parse(
      start +
        "<tr><td>Gemini Unrecognized Name</td><td>January 11, 2027</td></tr></table>",
    ),
  ).toBeNull();
});

test("an unrecognized DeepSeek announcement about multiple models fails the reading", () => {
  const deepseek = source("deepseek", "lifecycle");
  const old =
    "<p>The two legacy API model names, <code>example-old</code> and " +
    "<code>example-older</code>, will be discontinued in three months (2027-01-23).</p>";
  expect(deepseek.parse(old)).toHaveLength(2);
  expect(
    deepseek.parse(
      old +
        "<p>The models <code>example-a</code> and <code>example-b</code> will shut down in January.</p>",
    ),
  ).toBeNull();
});
