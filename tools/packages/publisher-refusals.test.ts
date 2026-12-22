// Scope: every refusal the host publisher can end an attempt with has a key in
// `publicationRefusals`, and a new literal refusal fails this test.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import {
  formatPublicationRefusal,
  publicationRefusalCode,
  publicationRefusals,
  type PublicationRefusalCode,
} from "../../packages/protocol/src/publication-preview.ts";

const PUBLISHER_DIR = join(
  import.meta.dir,
  "../../packages/dispatcher/src/publisher",
);

const KNOWN_KEYS = new Set(Object.keys(publicationRefusals));

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly detail: string;
}

function lineOf(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

type AstNode = Record<string, unknown>;

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && "type" in value;
}

function stringLiteral(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Literal" && typeof node.value === "string")
    return node.value;
  return undefined;
}

/** True when `node` is `publicationRefusals["known-key"]` or `publicationRefusals.knownKey`. */
function isCatalogLookup(node: unknown): boolean {
  if (!isNode(node) || node.type !== "MemberExpression") return false;
  const obj = node.object;
  if (!isNode(obj) || obj.type !== "Identifier") return false;
  if (obj.name !== "publicationRefusals") return false;
  if (node.computed) {
    const key = stringLiteral(node.property);
    return key !== undefined && KNOWN_KEYS.has(key);
  }
  return (
    isNode(node.property) &&
    node.property.type === "Identifier" &&
    typeof node.property.name === "string" &&
    KNOWN_KEYS.has(node.property.name)
  );
}

/** True when `node` is a known `publicationRefusals` key literal or a typed helper expression. */
function isKnownKeyArg(node: unknown): boolean {
  const key = stringLiteral(node);
  return key !== undefined && KNOWN_KEYS.has(key);
}

/** Scan TypeScript source for any publisher `"person"` refusal not keyed in `publicationRefusals`. */
function scanPublisherRefusals(file: string, source: string): Violation[] {
  const parsed = parseSync(file, source);
  const violations: Violation[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isNode(node)) return;

    // 1. `new PublicationProblem("person", arg)`
    if (
      node.type === "NewExpression" &&
      isNode(node.callee) &&
      node.callee.type === "Identifier" &&
      node.callee.name === "PublicationProblem" &&
      Array.isArray(node.arguments) &&
      stringLiteral(node.arguments[0]) === "person"
    ) {
      const reasonArg = node.arguments[1];
      if (!isCatalogLookup(reasonArg)) {
        violations.push({
          file,
          line: lineOf(source, Number(node.start ?? 0)),
          detail:
            'new PublicationProblem("person", ...) must use a key in publicationRefusals (via person(code, detail?))',
        });
      }
    }

    // 2. `person(arg, ...)` — first argument must be a known key in `publicationRefusals`
    // (or `publicationRefusals[key]` or typed identifier forwarded from a refusal-coded result).
    if (
      node.type === "CallExpression" &&
      isNode(node.callee) &&
      node.callee.type === "Identifier" &&
      node.callee.name === "person" &&
      Array.isArray(node.arguments)
    ) {
      const first = node.arguments[0];
      const lit = stringLiteral(first);
      if (lit !== undefined && !KNOWN_KEYS.has(lit)) {
        violations.push({
          file,
          line: lineOf(source, Number(node.start ?? 0)),
          detail: `person("${lit}") is a literal not keyed in publicationRefusals`,
        });
      } else if (isNode(first) && first.type === "TemplateLiteral") {
        violations.push({
          file,
          line: lineOf(source, Number(node.start ?? 0)),
          detail:
            "person(`...`) template literal is not keyed in publicationRefusals",
        });
      } else if (
        first !== undefined &&
        !isKnownKeyArg(first) &&
        !isCatalogLookup(first) &&
        !(isNode(first) && first.type === "MemberExpression") &&
        !(isNode(first) && first.type === "Identifier")
      ) {
        violations.push({
          file,
          line: lineOf(source, Number(node.start ?? 0)),
          detail: "person(...) must take a PublicationRefusalCode key",
        });
      }
    }

    // 3. Direct object literal `{ state: "person", reason: ... }` outside `outcome()`.
    if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
      const stateProp = node.properties.find(
        (prop) =>
          isNode(prop) &&
          prop.type === "Property" &&
          isNode(prop.key) &&
          prop.key.type === "Identifier" &&
          prop.key.name === "state" &&
          stringLiteral(prop.value) === "person",
      );
      if (stateProp) {
        const reasonProp = node.properties.find(
          (prop) =>
            isNode(prop) &&
            prop.type === "Property" &&
            isNode(prop.key) &&
            prop.key.type === "Identifier" &&
            prop.key.name === "reason",
        );
        if (
          isNode(reasonProp) &&
          !isCatalogLookup(reasonProp.value) &&
          (stringLiteral(reasonProp.value) !== undefined ||
            (isNode(reasonProp.value) &&
              reasonProp.value.type === "TemplateLiteral"))
        ) {
          violations.push({
            file,
            line: lineOf(source, Number(node.start ?? 0)),
            detail:
              '{ state: "person", reason: ... } uses a literal not in publicationRefusals',
          });
        }
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value);
    }
  };
  visit(parsed.program);
  return violations;
}

test("the refusal scanner catches a new literal refusal", () => {
  expect(
    scanPublisherRefusals(
      "synthetic.ts",
      'throw person("A brand new literal refusal");',
    ),
  ).toHaveLength(1);
  expect(
    scanPublisherRefusals(
      "synthetic.ts",
      'throw new PublicationProblem("person", "Another literal refusal");',
    ),
  ).toHaveLength(1);
  expect(
    scanPublisherRefusals(
      "synthetic.ts",
      ["throw person(`Dynamic $", "{x} literal`);"].join(""),
    ),
  ).toHaveLength(1);
  expect(
    scanPublisherRefusals("synthetic.ts", 'throw person("base-changed");'),
  ).toEqual([]);
});

test("every refusal the publisher can end with is keyed in publicationRefusals", () => {
  const files = [...new Bun.Glob("*.ts").scanSync(PUBLISHER_DIR)]
    .filter((name) => !name.endsWith(".test.ts"))
    .sort();
  expect(files.length).toBeGreaterThan(0);
  const violations: Violation[] = [];
  for (const name of files) {
    const source = readFileSync(join(PUBLISHER_DIR, name), "utf8");
    // `problem.ts` defines the `person` helper itself; ignore its single `new PublicationProblem` body.
    const checked =
      name === "problem.ts"
        ? source.replace(
            /export const person\b[\s\S]*?;\n/,
            "/* person helper */\n",
          )
        : source;
    violations.push(...scanPublisherRefusals(name, checked));
  }
  expect(violations).toEqual([]);
});

test("every publicationRefusals entry round-trips through format and lookup", () => {
  for (const [code, text] of Object.entries(publicationRefusals) as [
    PublicationRefusalCode,
    string,
  ][]) {
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(256);
    expect(publicationRefusalCode(text)).toBe(code);
    // Older hosts without a trailing period still match the catalogued key.
    expect(publicationRefusalCode(text.replace(/\.$/, ""))).toBe(code);
    // Parameterized refusals carry the fixed sentence followed by detail.
    const formatted = formatPublicationRefusal(code, "extra detail");
    expect(publicationRefusalCode(formatted)).toBe(code);
    // Multi-line summaries (e.g. a follow-up that wrote earlier lines first) still match.
    expect(
      publicationRefusalCode(`Commented https://example.com/1\n${formatted}`),
    ).toBe(code);
  }
  expect(publicationRefusalCode("Some unknown refusal text")).toBeUndefined();
  expect(publicationRefusalCode(undefined)).toBeUndefined();
});
