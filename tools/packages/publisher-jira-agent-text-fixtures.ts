// Jira document fixtures for rendering correctness and growth checks.
export const doc = (...content: unknown[]) => ({
  type: "doc",
  version: 1,
  content,
});
export const node = (type: string, attrs?: object, ...content: unknown[]) => ({
  type,
  ...(attrs ? { attrs } : {}),
  ...(content.length > 0 ? { content } : {}),
});
export const text = (words: string, href?: unknown, ...others: object[]) => ({
  ...{ type: "text", text: words },
  marks: [
    ...others,
    ...(href === undefined ? [] : [{ type: "link", attrs: { href } }]),
  ],
});
export const line = (...content: unknown[]) =>
  node("paragraph", undefined, ...content);
export const item = (...content: unknown[]) =>
  node("listItem", undefined, ...content);
export const cell = (...content: unknown[]) =>
  node("tableCell", undefined, ...content);
export const URL_A = "https://docs.example/plan?a=1#top";
/** A table of one row. */
export const row = (...cells: unknown[]) =>
  node("table", {}, node("tableRow", undefined, ...cells));

type Fixture = [name: string, of: (size: number) => unknown];
export type GrowthKind = "strings" | "leaves" | "trees";
export type GrowthCase = [
  name: string,
  of: (size: number) => unknown,
  kind: GrowthKind,
];

/** Long runs of one sign wherever Jira can put text. */
function* hostileStrings(): Generator<Fixture> {
  const signs = [
    " ",
    "\r",
    "\u2028",
    "|",
    "\\",
    "https://",
    "\n",
    "\t",
    " \n",
    "a ",
    "[",
    "]",
    "@",
    "(",
    "\u200d",
    "👍",
  ];
  const places: Record<string, (run: string) => unknown> = {
    "a text": (run) => line(text(run), text("a"), text(run)),
    "a cell": (run) => row(cell(line(text(run), text("a"), text(run)))),
    "a link": (run) => line(text(run, run), text("a", run), text("b", "x")),
    "a card": (run) => line(node("inlineCard", { url: `a${run}a` })),
    "a mention": (run) => line(node("mention", { id: run, text: `${run}a` })),
    "a date": (run) => line(node("date", { timestamp: `1${run}` })),
    "a picture": (run) => line(node("media", { alt: `a${run}a`, url: run })),
    "a title": (run) => node("expand", { title: `a${run}a` }),
    "a kind": (run) => node(`a${run}a`),
  };
  for (const [place, of] of Object.entries(places))
    for (const sign of signs)
      yield [
        `a run of ${JSON.stringify(sign)} in ${place}`,
        (size) => of(sign.repeat(size)),
      ];
}

const many = (size: number, of: (at: number) => unknown) =>
  Array.from({ length: size }, (_, at) => of(at));
const blankText = () => text(" ");
const alternatingLink = (at: number) => text("a", at % 2 ? URL_A : "x");
const hardBreak = () => node("hardBreak");
const manyMarks = (size: number) =>
  line({ ...text("a"), marks: many(size, () => ({ type: "em" })) });

const listsInItems = (size: number) => {
  let deep: unknown = line(text("a"));
  for (let at = 0; at < size; at += 1)
    deep = node("bulletList", undefined, item(line(text("a")), deep));
  return deep;
};

const nestedTables = (size: number) => {
  let deep: unknown = line(text("a"));
  for (let at = 0; at < size; at += 1) deep = row(cell(line(text("a")), deep));
  return deep;
};

const wideAndDeep: Fixture[] = [
  [
    "many siblings",
    (size) => node("blockquote", {}, ...many(size, () => line(text("a")))),
  ],
  [
    "many cells in a row",
    (size) => row(...many(size, () => cell(line(text("a"))))),
  ],
  [
    "many rows in a table",
    (size) =>
      node(
        "table",
        {},
        ...many(size, () => node("tableRow", undefined, cell(line(text("a"))))),
      ),
  ],
  [
    "many items in a list",
    (size) =>
      node("bulletList", {}, ...many(size, () => item(line(text("a"))))),
  ],
  ["many marks", manyMarks],
  ["lists in items", listsInItems],
  ["tables in cells", nestedTables],
];

function* hostileNodes(): Generator<GrowthCase> {
  const groups: [kind: GrowthKind, entries: Fixture[]][] = [
    [
      "leaves",
      [
        ["texts", blankText],
        ["linked texts", () => text("a", URL_A)],
        ["links in turn", alternatingLink],
        ["breaks", hardBreak],
        ["cards", () => node("inlineCard", { url: URL_A })],
        ["unknown nodes", () => node("hologram")],
      ],
    ],
    [
      "trees",
      [
        ["cells", () => cell(line(text("a")))],
        ["items", () => item(line(text("a")))],
      ],
    ],
  ];
  for (const [kind, entries] of groups) {
    for (const [name, of] of entries) {
      yield [`many ${name}`, (size) => line(...many(size, of)), kind];
      yield [
        `many ${name} in a cell`,
        (size) => row(cell(...many(size, of))),
        kind,
      ];
    }
  }
  const kinds =
    "blockquote bulletList orderedList listItem taskList table tableRow tableCell expand hologram";
  for (const kind of kinds.split(" "))
    yield [
      `${kind} in ${kind}`,
      (size) => {
        let deep: unknown = line(text("a"));
        for (let at = 0; at < size; at += 1)
          deep = node(kind, {}, line(text("a")), deep);
        return deep;
      },
      "trees",
    ];
  for (const [name, of] of wideAndDeep) yield [name, of, "trees"];
  for (const [name, of] of joining) yield [name, of, "leaves"];
}

const textPieces = (size: number, href?: string) =>
  many(size, () => text("a", href));
const joining: Fixture[] = [
  ["joining text pieces", (size) => line(...textPieces(size))],
  ["joining text pieces in a cell", (size) => row(cell(...textPieces(size)))],
  ["joining text under one link", (size) => line(...textPieces(size, URL_A))],
];

export const growthCases: GrowthCase[] = [
  ...Array.from(
    hostileStrings(),
    ([name, of]): GrowthCase => [name, of, "strings"],
  ),
  ...hostileNodes(),
];
