import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { type Evidence, EVIDENCE } from "./architecture.ts";
import { SAFEGUARD_EVIDENCE } from "./safeguards.ts";
import { SECURITY_EVIDENCE } from "./security.ts";

const repoRoot = join(import.meta.dir, "../../..");
const flat = (text: string) => text.replace(/\s+/g, " ");
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The titles of the tests that `source` calls `test` for: a plain title
    whole, and a composed one by what follows its last placeholder. Parsed, so
    a comment or a string that quotes a test is none. */
function titlesIn(source: string): string[] {
  const titles: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "test") {
      const [title] = node.arguments;
      if (title && ts.isStringLiteralLike(title)) titles.push(title.text);
      else if (title && ts.isTemplateExpression(title))
        titles.push(title.templateSpans.at(-1)?.literal.text.trimStart() ?? "");
    }
    ts.forEachChild(node, visit);
  };
  const file = ts.createSourceFile("a.ts", source, ts.ScriptTarget.Latest);
  visit(file);
  return titles;
}

/** Whether `source` declares the evidence: a test by its title, a theorem by
    its whole name, any other file by the sentence. */
function declares(file: string, source: string, holds: string): boolean {
  if (file.endsWith(".test.ts")) return titlesIn(source).includes(holds);
  if (file.endsWith(".lean"))
    return new RegExp(`^${literal(holds)}(?![\\w.'])`, "m").test(source);
  return flat(source).includes(flat(holds));
}

describe("the evidence of the architecture, security and safeguards pages", () => {
  const all = [EVIDENCE, SECURITY_EVIDENCE, SAFEGUARD_EVIDENCE]
    .flatMap((page) => Object.entries<readonly Evidence[]>(page))
    .flatMap(([figure, evidence]) =>
      evidence.map((one) => ({ figure, ...one })),
    );
  test("a longer title, a comment or a longer theorem name is no declaration", () => {
    const title = "one offer has one winner";
    const said = (source: string) => declares("a.test.ts", source, title);
    expect(said(`test("${title}", async () => {`)).toBe(true);
    expect(said(`  test(\n    "${title}",`)).toBe(true);
    expect(said(`test(\`\${name} ${title}\`, () => {`)).toBe(true);
    expect(said(`test("${title}, sometimes", () => {`)).toBe(false);
    expect(said(`// test("${title}")`)).toBe(false);
    expect(said(`/*\ntest("${title}")\n*/`)).toBe(false);
    expect(said(`const x = 1; /*\ntest("${title}")\n*/`)).toBe(false);
    expect(said(`const glob = "a/*"; test("${title}", run);`)).toBe(true);
    expect(declares("M.lean", "theorem holder' : a", "theorem holder")).toBe(
      false,
    );
  });

  // A renamed or removed test means its figure has to be checked again.
  test.each(all.filter((one) => !one.at))(
    "$figure: $file has '$holds'",
    ({ file, holds }) => {
      const source = readFileSync(join(repoRoot, file), "utf8");
      expect(declares(file, source, holds)).toBe(true);
    },
  );

  // A release does not change, so a checkout without its tag may skip this.
  const released = all.flatMap(({ at, ...one }) =>
    at ? [{ ...one, at }] : [],
  );
  test.each(released)("$figure: $file has '$holds' at $at", (one) => {
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-C", repoRoot, ...args]);
    if (git("rev-parse", "--verify", "--quiet", one.at).exitCode) return;
    const source = git("show", `${one.at}:${one.file}`).stdout.toString();
    expect(declares(one.file, source, one.holds)).toBe(true);
  });
});
