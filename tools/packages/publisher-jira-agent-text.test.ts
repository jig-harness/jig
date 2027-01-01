import { availableParallelism } from "node:os";
// Scope: how a document of Jira's reaches an agent as text: each kind of node,
// in a description and in a comment, what an address or a name from Jira cannot
// do to that text, and that the proof of a claim still reads as before.
import { Worker } from "node:worker_threads";
import { afterAll, expect, test } from "bun:test";
import {
  CUT,
  snapshotBody,
  snapshotComment,
} from "../../packages/dispatcher/src/host/issue.ts";
import { agentText } from "../../packages/dispatcher/src/publisher/jira-agent-text.ts";
import {
  isMarkerText,
  markerText,
} from "../../packages/dispatcher/src/publisher/jira-claim-look.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import {
  type GrowthKind,
  URL_A,
  cell,
  doc,
  growthCases,
  item,
  line,
  node,
  row,
  text,
} from "./publisher-jira-agent-text-fixtures.ts";
import {
  type WorkKind,
  type WorkResult,
  type WorkValue,
  documentWork,
} from "./publisher-jira-document-work.ts";

const ISSUE = "20001";
const LINKED = { marks: [{ type: "link", attrs: { href: URL_A } }] };

/** Everything that the client reads of one issue with this document. */
async function readBoth(
  body: unknown,
  isLeftOut: (text: string) => boolean = () => false,
) {
  // Load the HTTP fixtures only when the integration cases need them so
  // their heap does not contribute to the renderer's CPU samples.
  const [{ jiraClient }, F] = await Promise.all([
    import("../../packages/dispatcher/src/publisher/jira.ts"),
    import("./hub-jira-fixture.ts"),
  ]);
  const fields = {
    ...{ project: { id: F.PROJECT_ID }, summary: "x", assignee: null },
    ...{ status: { id: "1", name: "To Do", statusCategory: { key: "new" } } },
    ...{ labels: [], updated: F.jiraTime(1_000), description: body },
  };
  const comments = [{ id: "1", created: F.jiraTime(1_000), body }];
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) =>
      Response.json(
        new URL(url).pathname.endsWith("/comment")
          ? { startAt: 0, total: 1, comments }
          : { id: ISSUE, key: "PROJ-1", fields },
      ),
  });
  const base = `${server.url.origin}/ex/jira/${F.CLOUD_ID}`;
  const client = jiraClient({ base, accountId: "hub" }, () => F.JIRA_TOKEN);
  const shown = await client.readText(F.PROJECT_ID, ISSUE, {
    most: 50,
    wants: ({ text: words }) => !isLeftOut(words),
  });
  const { entries } = await client.comments(ISSUE);
  return {
    description: shown.description,
    comment: shown.comments[0]?.text,
    proof: entries[0]?.text,
  };
}

const URL_BAR = "https://docs.example/a|b?c=d|e";

const KINDS: readonly [name: string, content: unknown[], shown: string][] = [
  ...["\n", "\r", "\r\n", "\v", "\f", "\u0085", "\u2028", "\u2029"].map(
    (end): [string, unknown[], string] => [
      `line end ${JSON.stringify(end)} in a cell`,
      [row(cell(line(text(`a${end}b`))), cell(line(text("c"))))],
      "| a / b | c |",
    ],
  ),
  [
    "bar in a cell",
    [
      row(
        cell(line(text("a | b"))),
        cell(line(node("status", { text: "c|d" }))),
      ),
      line(text("a | b")),
    ],
    "| a \\| b | [status: c\\|d] |\na | b",
  ],
  [
    "table in a cell",
    [row(cell(line(text("a")), row(cell(line(text("b|c"))))))],
    "| a / | b\\|c | |",
  ],
  [
    "bar in an address",
    [
      line(text("a", URL_BAR)),
      row(
        cell(line(text("a", URL_BAR))),
        cell(line(text(URL_BAR, URL_BAR))),
        cell(line(node("inlineCard", { url: URL_BAR }))),
        cell(line(text(`See ${URL_BAR} | b`))),
        cell(line(text("a", "mailto:a|b"))),
      ),
    ],
    [
      "a (https://docs.example/a%7Cb?c=d%7Ce)\n| a (https://docs.example/a%7Cb?c=d%7Ce)",
      "https://docs.example/a%7Cb?c=d%7Ce | https://docs.example/a%7Cb?c=d%7Ce",
      "See https://docs.example/a%7Cb?c=d%7Ce \\| b | a (mailto:a%7Cb) |",
    ].join(" | "),
  ],
  [
    "address behind a frame around a picture",
    [
      { ...node("mediaSingle", {}, node("media", { alt: "a" })), ...LINKED },
      line(text("b")),
    ],
    `[attachment: a] (${URL_A})\nb`,
  ],
  [
    "address behind a frame and its picture stands once",
    [
      {
        ...node(
          "mediaSingle",
          {},
          { ...node("media", { alt: "a" }), ...LINKED },
        ),
        ...LINKED,
      },
    ],
    `[attachment: a] (${URL_A})`,
  ],
  [
    "address behind a frame with words under its picture",
    [
      {
        ...node(
          "mediaSingle",
          {},
          node("media"),
          node("caption", {}, text("b", "x")),
        ),
        ...LINKED,
      },
    ],
    `[attachment] b (x)\n(${URL_A})`,
  ],
  [
    "address behind an unknown part after a word with the same one",
    [line(text("a", URL_A), { ...node("hologram"), ...LINKED }, text("b"))],
    `a (${URL_A}) [unknown part: hologram] (${URL_A}) b`,
  ],
  [
    "words with breaks in a cell",
    [
      node(
        "table",
        {},
        node(
          "tableRow",
          undefined,
          cell(
            line(text("a  b"), text(" \n\n c"), text("d\n")),
            line(text(" e")),
          ),
        ),
      ),
    ],
    "| a  b / cd /  /  e |",
  ],
  [
    "linked address after a linked word",
    [
      line(
        text("a", URL_A),
        text(" "),
        text("https://b.example", "https://b.example"),
      ),
    ],
    `a (${URL_A}) https://b.example`,
  ],
  [
    "name with square brackets",
    [line(node("status", { text: "[a] b]" }))],
    "[status: (a) b)]",
  ],
  [
    "cell that begins with an empty line",
    [
      node(
        "table",
        {},
        node("tableRow", undefined, cell(line(), line(text("a")))),
      ),
    ],
    "| a |",
  ],
  [
    "smart link",
    [line(text("See "), node("inlineCard", { url: URL_A }), text(", now"))],
    `See ${URL_A}, now`,
  ],
  [
    "smart link that touches words",
    [
      line(
        text("see"),
        node("inlineCard", { url: URL_A }),
        text("and"),
        node("inlineCard", { url: URL_A }),
        node("inlineCard", { url: URL_A }),
      ),
    ],
    `see ${URL_A} and ${URL_A} ${URL_A}`,
  ],
  [
    "smart link in brackets",
    [line(text("("), node("inlineCard", { url: URL_A }), text(")"))],
    `(${URL_A})`,
  ],
  [
    "smart link with data alone",
    [line(node("inlineCard", { data: { name: "Plan" } }))],
    "[smart link without an address]",
  ],
  [
    "block card",
    [node("blockCard", { url: URL_A }), line(text("After"))],
    `${URL_A}\nAfter`,
  ],
  [
    "block card of a data source",
    [node("blockCard", { datasource: { id: "1" } })],
    "[smart link without an address]",
  ],
  [
    "embedded card",
    [node("embedCard", { url: URL_A, layout: "wide" }), line(text("After"))],
    `${URL_A}\nAfter`,
  ],
  [
    "mention",
    [
      line(
        text("Ask "),
        node("mention", { id: "a-1", text: "@Robin" }),
        text("!"),
      ),
    ],
    "Ask @Robin!",
  ],
  [
    "mention without its sign",
    [line(node("mention", { id: "a-1", text: "Robin" }))],
    "@Robin",
  ],
  [
    "mention without a name",
    [line(node("mention", { id: "a-1" }))],
    "[mention without a name]",
  ],
  [
    "mention with an empty name",
    [line(node("mention", { id: "a-1", text: "@" }))],
    "[mention without a name]",
  ],
  [
    "mention that names the account ID",
    [line(node("mention", { id: "a-1", text: "@a-1" }))],
    "[mention without a name]",
  ],
  [
    "linked word",
    [line(text("See "), text("here", URL_A), text(" now"))],
    `See here (${URL_A}) now`,
  ],
  [
    "linked word in two styles",
    [line(text("he", URL_A, { type: "strong" }), text("re", URL_A), text("!"))],
    `here (${URL_A})!`,
  ],
  [
    "linked words with two addresses",
    [line(text("a", URL_A), text("b", "https://b.example"))],
    `a (${URL_A})b (https://b.example)`,
  ],
  [
    "linked words with a break",
    [line(text("a", URL_A), node("hardBreak"), text("b", URL_A))],
    `a (${URL_A})\nb (${URL_A})`,
  ],
  ["linked address", [line(text(URL_A, URL_A), text("."))], `${URL_A}.`],
  [
    "linked address in two parts",
    [
      line(
        text("https://", "https://b.example"),
        text("b.example", "https://b.example"),
      ),
    ],
    "https://b.example",
  ],
  [
    "address that hides another",
    [line(text("https://a.example", "https://b.example"))],
    "https://a.example (https://b.example)",
  ],
  [
    "link without an address",
    [line(text("here", 7), text(" now"))],
    "here (link without an address) now",
  ],
  [
    "emoji",
    [line(text("Good "), node("emoji", { shortName: ":+1:", text: "👍" }))],
    "Good 👍",
  ],
  [
    "emoji of joined signs",
    [line(node("emoji", { shortName: ":x:", text: "👩‍💻" }))],
    "👩‍💻",
  ],
  [
    "emoji without a sign",
    [line(node("emoji", { shortName: ":party:" }))],
    ":party:",
  ],
  ["emoji without anything", [line(node("emoji", {}))], "[emoji]"],
  [
    "date",
    [
      line(
        text("By "),
        node("date", { timestamp: "1798588800000" }),
        text("."),
      ),
    ],
    "By 2026-12-30.",
  ],
  ["date that is none", [line(node("date", { timestamp: "soon" }))], "[date]"],
  [
    "date beyond the calendar",
    [line(node("date", { timestamp: "9".repeat(16) }))],
    "[date]",
  ],
  [
    "status",
    [line(node("status", { text: "In review", color: "blue" }))],
    "[status: In review]",
  ],
  [
    "status without a text",
    [line(node("status", { color: "blue" }))],
    "[status]",
  ],
  [
    "picture",
    [
      node(
        "mediaSingle",
        { layout: "center" },
        node("media", {
          type: "file",
          id: "1",
          collection: "c",
          alt: "The queue",
        }),
        node("caption", undefined, text("Before")),
      ),
      line(text("After")),
    ],
    "[attachment: The queue] Before\nAfter",
  ],
  [
    "files",
    [
      node(
        "mediaGroup",
        undefined,
        node("media", { id: "1" }),
        node("media", { id: "2" }),
      ),
      line(text("After")),
    ],
    "[attachment] [attachment]\nAfter",
  ],
  [
    "picture from elsewhere",
    [node("mediaSingle", {}, node("media", { type: "external", url: URL_A }))],
    `[attachment] (${URL_A})`,
  ],
  [
    "picture with a link",
    [
      node(
        "mediaSingle",
        {},
        {
          ...node("media", { id: "1" }),
          marks: [{ type: "link", attrs: { href: URL_A } }],
        },
      ),
    ],
    `[attachment] (${URL_A})`,
  ],
  [
    "file in a line",
    [
      line(
        text("See "),
        node("mediaInline", { id: "1", collection: "c", alt: "log.txt" }),
      ),
    ],
    "See [attachment: log.txt]",
  ],
  [
    "tasks",
    [
      node(
        "taskList",
        {},
        node("taskItem", { state: "DONE" }, text("One")),
        node("taskItem", { state: "TODO" }, text("Two")),
        node(
          "taskList",
          {},
          node("blockTaskItem", { state: "TODO" }, line(text("Three"))),
        ),
        node("taskItem", { state: "LATER" }, text("Four")),
        node("taskItem", {}, text("Five")),
      ),
      line(text("After")),
    ],
    "- [x] One\n- [ ] Two\n  - [ ] Three\n- [task: LATER] Four\n- [task] Five\nAfter",
  ],
  [
    "decisions",
    [
      node(
        "decisionList",
        {},
        node("decisionItem", { state: "DECIDED" }, text("One")),
        node("decisionItem", {}, text("Two")),
      ),
    ],
    "- [decision: DECIDED] One\n- [decision] Two",
  ],
  [
    "lists",
    [
      node(
        "bulletList",
        undefined,
        item(
          line(text("One")),
          node(
            "orderedList",
            { order: 3 },
            item(line(text("Three"))),
            item(line(text("Four"))),
          ),
        ),
        item(line(text("Two"))),
      ),
      node("orderedList", undefined, item(line(text("First")))),
      line(text("After")),
    ],
    "- One\n  3. Three\n  4. Four\n- Two\n1. First\nAfter",
  ],
  [
    "table",
    [
      node(
        "table",
        {},
        node(
          "tableRow",
          undefined,
          node("tableHeader", {}, line(text("Name"))),
          node("tableHeader", {}, line(text("Use"))),
        ),
        node(
          "tableRow",
          undefined,
          cell(line(text("a")), line(text("b"))),
          cell(line()),
        ),
        node(
          "tableRow",
          undefined,
          cell(),
          cell(node("codeBlock", {}, text("x\n  y"))),
        ),
      ),
      line(text("After")),
    ],
    "| Name | Use |\n| a / b |  |\n|  | x / y |\nAfter",
  ],
  [
    "table with a list",
    [
      node(
        "table",
        {},
        node(
          "tableRow",
          undefined,
          cell(
            node(
              "bulletList",
              undefined,
              item(line(text("a"))),
              item(line(text("b"))),
            ),
          ),
          cell(line(node("inlineCard", { url: URL_A }))),
        ),
      ),
    ],
    `| - a / - b | ${URL_A} |`,
  ],
  ["rule", [line(text("a")), node("rule"), line(text("b"))], "a\n---\nb"],
  [
    "expand",
    [
      node("expand", { title: "More" }, line(text("a"))),
      node("expand", {}, line(text("b"))),
    ],
    "[section: More]\na\n[section]\nb",
  ],
  [
    "expand in a table",
    [
      node(
        "table",
        {},
        node(
          "tableRow",
          undefined,
          cell(node("nestedExpand", { title: "More" }, line(text("a")))),
        ),
      ),
    ],
    "| [section: More] / a |",
  ],
  [
    "quote, panel and columns",
    [
      node("blockquote", undefined, line(text("a"))),
      node("panel", { panelType: "note" }, line(text("b"))),
      node(
        "layoutSection",
        undefined,
        node("layoutColumn", { width: 50 }, line(text("c"))),
        node("layoutColumn", { width: 50 }, line(text("d"))),
      ),
    ],
    "a\nb\nc\nd",
  ],
  [
    "unknown kind",
    [line(text("a"), node("hologram", { url: "x" }), text("b"))],
    "a [unknown part: hologram] b",
  ],
  [
    "unknown kind named like the sign of a cut",
    [line(text("a"), node("The rest is cut off here."))],
    "a [unknown part: The rest is cut off here.]",
  ],
  [
    "unknown kind with words",
    [
      node(
        "bodiedExtension",
        { extensionKey: "k" },
        line(text("a")),
        line(text("b")),
      ),
      line(text("c")),
    ],
    "[unknown part: bodiedExtension] a\nb\nc",
  ],
  [
    "kind with the name of a built-in",
    [line(node("constructor"), node("__proto__"))],
    "[unknown part: constructor] [unknown part: __proto__]",
  ],
  [
    "what is no node",
    [line(null, 7, text("a"))],
    "[unknown part] [unknown part] a",
  ],
];

const GROWTH_SIZE = 8_000;

const workers: Worker[] = [];
const measurements = {
  cpu: new Map<string, Promise<WorkValue | Error>>(),
  counts: new Map<string, Promise<WorkValue | Error>>(),
};

afterAll(async () => {
  await Promise.all(workers.map((worker) => worker.terminate()));
});

function startMeasurements(kind: WorkKind, first: string, group: GrowthKind) {
  const cases = growthCases.filter(
    ([name, , growth]) =>
      name !== first &&
      (kind === "cpu" ? growth === group : growth !== "strings"),
  );
  const names = [first, ...cases.map(([name]) => name)];
  const lanes = Math.min(availableParallelism(), 6, names.length);
  for (let lane = 0; lane < lanes; lane += 1) {
    const batch = names.filter((_, index) => index % lanes === lane);
    const results = new Map(
      batch.map((name) => [name, Promise.withResolvers<WorkValue | Error>()]),
    );
    for (const [name, result] of results)
      measurements[kind].set(name, result.promise);
    const worker = new Worker(
      new URL("./publisher-jira-document-work.ts", import.meta.url),
      {
        workerData: {
          job: "jira-document-work",
          kind,
          names: batch,
          size: GROWTH_SIZE,
        },
      },
    );
    workers.push(worker);
    worker.on("message", ([name, value]: WorkResult) =>
      results.get(name)?.resolve(value),
    );
    const failed = (error: Error) => {
      for (const result of results.values()) result.resolve(error);
    };
    worker.once("error", failed);
    worker.once("exit", (code) =>
      failed(new Error(`Jira measurement worker exited ${code}`)),
    );
  }
}

async function measured(kind: WorkKind, name: string, group: GrowthKind) {
  const cases = measurements[kind];
  if (!cases.has(name)) startMeasurements(kind, name, group);
  const result = await cases.get(name);
  if (result instanceof Error) throw result;
  if (result === undefined)
    throw new Defect(`Missing Jira measurement: ${name}`);
  return result;
}

// A worker samples one kind of input so its heap history comes from
// comparable renders.
const cpuCases = (["strings", "leaves", "trees"] as const).flatMap((kind) =>
  growthCases.filter(([, , growth]) => growth === kind),
);

test.each(cpuCases)(
  "rendering CPU work grows with the input: %s",
  async (name, _, growth) => {
    const ratio = await measured("cpu", name, growth);
    if (typeof ratio !== "number")
      throw new Defect(`Missing Jira CPU ratio: ${name}`);
    expect(ratio).toBeLessThan(9);
  },
);

test.each(growthCases)(
  "rendering reads and output grow with the input: %s",
  async (name, of, growth) => {
    const growsByNodes = growth !== "strings";
    const counts = growsByNodes
      ? await measured("counts", name, growth)
      : ([
          documentWork(doc(of(GROWTH_SIZE))),
          documentWork(doc(of(4 * GROWTH_SIZE))),
        ] as const);
    if (typeof counts === "number")
      throw new Defect(`Missing Jira document counts: ${name}`);
    const [one, four] = counts;
    expect(one.reads).toBeGreaterThan(growsByNodes ? GROWTH_SIZE : 0);
    // Longer strings do not add fields to read.
    const readLimit = growsByNodes ? 5 : 2;
    expect(four.reads).toBeLessThan(readLimit * one.reads);
    expect(four.length).toBeLessThan(5 * Math.max(1, one.length));
  },
);

test.each(KINDS)(
  "%s: in the description and in a comment",
  async (_, content, shown) => {
    const read = await readBoth(doc(...content));
    expect(read.description).toBe(shown);
    expect(read.comment).toBe(shown);
  },
);

test("no description is an empty text, and one that is no document says so", async () => {
  for (const none of [undefined, null, ""]) expect(agentText(none)).toBe("");
  expect((await readBoth(null)).description).toBe("");
  expect(agentText(doc())).toBe("");
  for (const odd of ["Do part A", 7, [], {}, { type: "paragraph" }])
    expect((await readBoth(odd)).description).toBe(
      "[This text could not be read]",
    );
  // Such a comment is left out, as before: the proof reads it as null.
  expect(await readBoth("Do part A")).toMatchObject({
    comment: undefined,
    proof: null,
  });
});

test("the words of people stay as they were, letter for letter", async () => {
  const { dice } = await import("./jira-claim-fixture.ts");
  const roll = dice(83);
  const words = [
    " a",
    "b ",
    "",
    "\n",
    "x\ny",
    "[z]",
    "  ",
    "ä\u200d",
    "|",
    "- ",
  ];
  const inline = () =>
    roll.chance(0.2) ? node("hardBreak") : text(roll.of(words));
  const some = <T>(one: () => T) =>
    Array.from({ length: roll.of([0, 1, 2, 3, 4]) }, one);
  for (let count = 0; count < 300; count += 1) {
    const block = () =>
      node(roll.of(["paragraph", "heading", "codeBlock"]), {}, ...some(inline));
    const { description, comment, proof } = await readBoth(doc(...some(block)));
    expect(description).toBe(proof ?? "no text");
    // A blank comment is left out.
    expect(comment).toBe(proof?.trim() ? proof : undefined);
  }
});

test("a comment that holds no bare text but a sign of something is no blank one", async () => {
  const card = node("inlineCard", { url: URL_A });
  for (const [content, shown] of [
    [line(card), URL_A],
    [node("mediaGroup", {}, node("media", { id: "1" })), "[attachment]"],
    [line(text("  "), node("hardBreak")), undefined],
    [line(node("emoji", { text: "👍" })), "👍"],
  ] as const)
    expect((await readBoth(doc(content))).comment).toBe(shown);
});

/** The reading that the proof had before an agent's text got one of its own. */
function bareText(value: unknown): string {
  const { type, text: words, content } = Object(value);
  const inner = Array.isArray(content) ? content.map(bareText).join("") : "";
  const isLine = ["paragraph", "heading", "codeBlock"].includes(type);
  const own = type === "text" ? words : type === "hardBreak" ? "\n" : "";
  return own + inner + (isLine ? "\n" : "");
}

test("an address with a bar opens the same page", async () => {
  const asked: string[] = [];
  await using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      const { pathname, searchParams } = new URL(url);
      asked.push(`${decodeURIComponent(pathname)} ${searchParams.get("c")}`);
      return new Response();
    },
  });
  const url = `${server.url.origin}/a|b?c=d|e`;
  const shown = agentText(doc(row(cell(line(node("inlineCard", { url }))))));
  for (const one of [url, shown.slice(2, -2)]) await fetch(one);
  expect(asked).toEqual(["/a|b d|e", "/a|b d|e"]);
});

test("Jig's own marker reaches no agent, and what stands beside one does", async () => {
  const marker = markerText("hub-1", "a".repeat(32));
  const [first = "", second = ""] = marker.split("\n");
  const attrs = { localId: "x" };
  const given = async (...content: unknown[]) => {
    const { comment, proof } = await readBoth(doc(...content), isMarkerText);
    return { shown: comment, isProof: isMarkerText(proof ?? "") };
  };
  // As Jig writes it, and in each shape in which the proof still knows it.
  for (const content of [
    [line(text(first)), line(text(second))],
    [
      node("paragraph", attrs, text(first)),
      node("paragraph", attrs, text(second)),
    ],
    [line(text(first), node("hardBreak"), text(second))],
    [
      line(text(first.slice(0, 9)), text(first.slice(9))),
      line(text(second)),
      line(),
    ],
    [node("codeBlock", {}, text(marker))],
  ])
    expect(await given(...content)).toEqual({
      shown: undefined,
      isProof: true,
    });

  const beside = [
    line(text(first)),
    line(text(second), node("inlineCard", { url: URL_A })),
  ];
  expect(await given(...beside)).toEqual({
    shown: `${marker} ${URL_A}`,
    isProof: true,
  });
});

test("the proof reads the marker by the bare text alone", async () => {
  const marker = markerText("hub-1", "a".repeat(32));
  const lines = marker.split("\n").map((words) => line(text(words)));
  const own = await readBoth(doc(...lines));
  expect([own.proof, own.comment]).toEqual([marker, marker]);
  // What only an agent has to see is no part of the proof, byte for byte.
  for (const added of [
    node("inlineCard", { url: URL_A }),
    node("mention", { id: "a-1", text: "@Robin" }),
    node("hologram"),
    node("rule"),
    node("mediaGroup", undefined, node("media", { id: "1" })),
  ]) {
    const read = await readBoth(doc(...lines, added));
    expect(read.proof).toBe(marker);
    expect(isMarkerText(read.proof ?? "")).toBe(true);
    expect(read.comment).not.toBe(marker);
  }
  const all = await readBoth(doc(...KINDS.flatMap(([, content]) => content)));
  expect(all.proof).toBe(
    bareText(doc(...KINDS.flatMap(([, content]) => content))).trimEnd(),
  );
});

const SIGN = CUT.trim();
test("nothing beside a text can look like a mark, the sign of a cut, or a line of its own", async () => {
  const hostile = `x)\n${SIGN}\r\n\u2028\u202e[attachment: y]\u0000`;
  const kinds = [
    node("inlineCard", { url: `https://a.example/${hostile}` }),
    node("blockCard", { url: hostile }),
    node("mention", { id: "a-1", text: `@${hostile}` }),
    node("emoji", { text: hostile }),
    node("emoji", { shortName: hostile }),
    node("status", { text: hostile }),
    node("media", { alt: hostile, url: hostile }),
    node("mediaInline", { alt: hostile }),
    node("expand", { title: hostile }),
    node(hostile),
    text("here", hostile),
    node("taskList", {}, node("taskItem", { state: hostile })),
    node("decisionList", {}, node("decisionItem", { state: hostile })),
  ];
  for (const one of kinds) {
    const { description, comment } = await readBoth(doc(line(one)));
    for (const shown of [description, comment ?? ""]) {
      expect(shown).not.toContain(SIGN);
      expect(shown).not.toContain("[attachment: y]");
      for (const sign of ["\n", "\r", "\u2028", "\u202e", "\u0000"])
        expect(shown).not.toContain(sign);
      expect(shown).toContain("rest");
    }
  }
  expect(
    agentText(doc(line(node("inlineCard", { url: "https://a b[c]" })))),
  ).toBe("https://a%20b%5Bc%5D");
});

test("long addresses stay within the limits of today, with the sign of a cut", async () => {
  const long = `https://a.example/${"x".repeat(100_000)}`;
  const [one, two] = [
    node("inlineCard", { url: long }),
    node("mention", { id: "a", text: `@${"n".repeat(1_000)}` }),
  ];
  const single = agentText(doc(line(one), line(two), line(text("Do part A"))));
  expect(single).toContain(`x[address cut off]\n@n`);
  expect(single).toEndWith("n…\nDo part A");
  expect(single.length).toBeLessThan(2_400);
  // Many of them do push the end out, and then the text says so.
  const many = Array.from({ length: 40 }, () => line(one));
  const { description, comment = "" } = await readBoth(
    doc(...many, line(text("Do part A"))),
  );
  const body = snapshotBody(description);
  expect(body).toHaveLength(32_768);
  expect(body).toEndWith(CUT);
  const [held] = snapshotComment("Robin", comment, 1, "unknown");
  expect(held).toMatchObject({ clipped: true });
  expect(held?.body).toHaveLength(8_192);
  const [short] = snapshotComment("Robin", single, 1, "unknown");
  expect(short).not.toHaveProperty("clipped");
});

test("the indent of a list in a list ends somewhere", () => {
  let deep = node("bulletList", undefined, item(line(text("a"))));
  for (let at = 0; at < 5_000; at += 1)
    deep = node("bulletList", undefined, item(line(text("a")), deep));
  const lines = agentText(doc(deep)).split("\n");
  expect(lines.slice(0, 3)).toEqual(["- a", "  - a", "    - a"]);
  expect(lines.at(-1)).toBe(`${" ".repeat(16)}- a`);
});

test("a document nested deeper than any stack is read whole", () => {
  for (const kind of ["blockquote", "bulletList", "tableCell", "hologram"]) {
    let deep: unknown = line(text("Do part A"));
    for (let at = 0; at < 200_000; at += 1) deep = node(kind, {}, deep);
    expect(agentText(doc(deep))).toContain("Do part A");
  }
});
