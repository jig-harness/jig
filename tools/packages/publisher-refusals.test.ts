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

interface RefusalAliases {
  readonly problemNames: ReadonlySet<string>;
  readonly personNames: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

function importName(node: unknown): string | undefined {
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string")
    return node.name;
  return stringLiteral(node);
}

/** Resolve local names and namespace aliases for `PublicationProblem` and `person`. */
function collectAliases(program: unknown): RefusalAliases {
  const problemNames = new Set(["PublicationProblem"]);
  const personNames = new Set(["person"]);
  const namespaces = new Set<string>();
  if (!isNode(program) || !Array.isArray(program.body))
    return { problemNames, personNames, namespaces };
  for (const stmt of program.body) {
    if (!isNode(stmt) || stmt.type !== "ImportDeclaration") continue;
    const specifiers = Array.isArray(stmt.specifiers) ? stmt.specifiers : [];
    for (const spec of specifiers) {
      if (!isNode(spec)) continue;
      const local = importName(spec.local);
      if (!local) continue;
      if (spec.type === "ImportNamespaceSpecifier") {
        const src = stringLiteral(stmt.source) ?? "";
        if (src.endsWith("/problem.ts") || src.endsWith("/work.ts"))
          namespaces.add(local);
      } else if (spec.type === "ImportSpecifier") {
        const imported = importName(spec.imported);
        if (imported === "PublicationProblem") problemNames.add(local);
        if (imported === "person") personNames.add(local);
      }
    }
  }
  return { problemNames, personNames, namespaces };
}

function matchesTarget(
  callee: unknown,
  directNames: ReadonlySet<string>,
  memberName: string,
  namespaces: ReadonlySet<string>,
): boolean {
  if (!isNode(callee)) return false;
  if (callee.type === "Identifier" && typeof callee.name === "string")
    return directNames.has(callee.name);
  if (
    callee.type === "MemberExpression" &&
    isNode(callee.object) &&
    callee.object.type === "Identifier" &&
    typeof callee.object.name === "string" &&
    namespaces.has(callee.object.name) &&
    (callee.computed
      ? stringLiteral(callee.property) === memberName
      : isNode(callee.property) &&
        callee.property.type === "Identifier" &&
        callee.property.name === memberName)
  )
    return true;
  return false;
}

function checkNewProblem(
  node: AstNode,
  aliases: RefusalAliases,
  file: string,
  source: string,
): Violation | undefined {
  if (
    node.type !== "NewExpression" ||
    !matchesTarget(
      node.callee,
      aliases.problemNames,
      "PublicationProblem",
      aliases.namespaces,
    ) ||
    !Array.isArray(node.arguments) ||
    stringLiteral(node.arguments[0]) !== "person"
  )
    return undefined;
  if (isCatalogLookup(node.arguments[1])) return undefined;
  return {
    file,
    line: lineOf(source, Number(node.start ?? 0)),
    detail:
      'new PublicationProblem("person", ...) must use a key in publicationRefusals (via person(code, detail?))',
  };
}

function checkPersonCall(
  node: AstNode,
  aliases: RefusalAliases,
  file: string,
  source: string,
): Violation | undefined {
  if (
    node.type !== "CallExpression" ||
    !matchesTarget(
      node.callee,
      aliases.personNames,
      "person",
      aliases.namespaces,
    ) ||
    !Array.isArray(node.arguments)
  )
    return undefined;
  const first = node.arguments[0];
  const lit = stringLiteral(first);
  if (lit !== undefined && !KNOWN_KEYS.has(lit))
    return {
      file,
      line: lineOf(source, Number(node.start ?? 0)),
      detail: `person("${lit}") is a literal not keyed in publicationRefusals`,
    };
  if (isNode(first) && first.type === "TemplateLiteral")
    return {
      file,
      line: lineOf(source, Number(node.start ?? 0)),
      detail:
        "person(`...`) template literal is not keyed in publicationRefusals",
    };
  if (
    first !== undefined &&
    !isKnownKeyArg(first) &&
    !isCatalogLookup(first) &&
    !(isNode(first) && first.type === "MemberExpression") &&
    !(isNode(first) && first.type === "Identifier")
  )
    return {
      file,
      line: lineOf(source, Number(node.start ?? 0)),
      detail: "person(...) must take a PublicationRefusalCode key",
    };
  return undefined;
}

function checkPersonObject(
  node: AstNode,
  file: string,
  source: string,
): Violation | undefined {
  if (node.type !== "ObjectExpression" || !Array.isArray(node.properties))
    return undefined;
  const stateProp = node.properties.find(
    (prop) =>
      isNode(prop) &&
      prop.type === "Property" &&
      isNode(prop.key) &&
      prop.key.type === "Identifier" &&
      prop.key.name === "state" &&
      stringLiteral(prop.value) === "person",
  );
  if (!stateProp) return undefined;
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
      (isNode(reasonProp.value) && reasonProp.value.type === "TemplateLiteral"))
  )
    return {
      file,
      line: lineOf(source, Number(node.start ?? 0)),
      detail:
        '{ state: "person", reason: ... } uses a literal not in publicationRefusals',
    };
  return undefined;
}

/** Scan TypeScript source for any publisher `"person"` refusal not keyed in `publicationRefusals`. */
function scanPublisherRefusals(file: string, source: string): Violation[] {
  const parsed = parseSync(file, source);
  const aliases = collectAliases(parsed.program);
  const violations: Violation[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isNode(node)) return;
    for (const found of [
      checkNewProblem(node, aliases, file, source),
      checkPersonCall(node, aliases, file, source),
      checkPersonObject(node, file, source),
    ]) {
      if (found) violations.push(found);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue;
      visit(value);
    }
  };
  visit(parsed.program);
  return violations;
}

test("the refusal scanner catches a new literal refusal (including aliased imports)", () => {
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
    scanPublisherRefusals(
      "synthetic.ts",
      'import { PublicationProblem as Problem } from "./problem.ts";\nthrow new Problem("person", "Aliased literal refusal");',
    ),
  ).toHaveLength(1);
  expect(
    scanPublisherRefusals(
      "synthetic.ts",
      'import { person as refuse } from "./problem.ts";\nthrow refuse("Aliased helper refusal");',
    ),
  ).toHaveLength(1);
  expect(
    scanPublisherRefusals(
      "synthetic.ts",
      'import * as prob from "./problem.ts";\nthrow new prob.PublicationProblem("person", "Namespace literal");\nthrow prob.person("Namespace helper");\nthrow new prob["PublicationProblem"]("person", "Computed namespace literal");\nthrow prob["person"]("Computed namespace helper");',
    ),
  ).toHaveLength(4);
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

test("publicationRefusalCode maps older-host parameterized messages to catalog keys", () => {
  const legacy: readonly (readonly [string, PublicationRefusalCode])[] = [
    [
      "Cannot push workflow file(s) (.github/workflows/ci.yml): token lacks workflows scope",
      "workflow-push-right",
    ],
    [
      "This host's publisher settings do not name acme/app",
      "repo-unconfigured",
    ],
    [
      "The hub does not admit it: pushing the branch (already-used)",
      "hub-unadmitted",
    ],
    ["pushing the branch was refused: branch protection", "write-refused"],
    ["opening the pull request did not succeed", "write-failed"],
    [
      "GitHub answers for another repository than acme/app",
      "forge-repo-mismatch",
    ],
    ["This host's git could not fetch (exit code 128)", "git-command-failed"],
    [
      "This host's record of the publication is damaged at /var/lib/pub/prepared.json",
      "record-damaged",
    ],
    [
      "This host's record of the publication is missing at /var/lib/pub/prepared.json",
      "record-missing",
    ],
    [
      "This host has no Linear token configured for organization org-1",
      "linear-token-missing",
    ],
    ["This host does not serve Linear team team-1", "linear-team-unserved"],
    [
      "Linear team team-1 maps to acme/one, not acme/two",
      "linear-team-mismatch",
    ],
    [
      'Linear team has no unique workflow state named "Done"',
      "linear-state-ambiguous",
    ],
    ["Linear did not confirm assignee user-1", "linear-assignee-unconfirmed"],
    [
      "Linear assignee user-1 is not visible in organization org-1",
      "linear-assignee-hidden",
    ],
  ];
  for (const [message, expected] of legacy) {
    expect(publicationRefusalCode(message)).toBe(expected);
  }
  // Exact catalog entries on any line take precedence over unanchored legacy patterns on earlier lines.
  expect(
    publicationRefusalCode(
      `Comment was refused: unavailable\n${publicationRefusals["branch-absent"]}`,
    ),
  ).toBe("branch-absent");
});
