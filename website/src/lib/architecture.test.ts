import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIGURES, OUTAGE_EVIDENCE } from "./architecture.ts";

const repoRoot = join(import.meta.dir, "../../..");
const flat = (text: string) => text.replace(/\s+/g, " ");
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `source` declares the evidence: a test by its whole title, or by
    all that follows its last placeholder; a theorem by its whole name; any
    other file by the sentence. */
function declares(file: string, source: string, holds: string): boolean {
  if (file.endsWith(".test.ts"))
    return new RegExp(
      `^\\s*test\\(\\s*(["'\`])([^"'\`]*\\$\\{\\w+\\} )?${literal(holds)}\\1`,
      "m",
    ).test(source);
  if (file.endsWith(".lean"))
    return new RegExp(`^${literal(holds)}(?![\\w.'])`, "m").test(source);
  return flat(source).includes(flat(holds));
}

describe("the architecture page's evidence", () => {
  const all = [
    ...Object.entries(FIGURES).flatMap(([figure, { evidence }]) =>
      evidence.map((one) => ({ figure, ...one })),
    ),
    ...OUTAGE_EVIDENCE.map((one) => ({ figure: "outages", ...one })),
  ];
  test("a longer title, a comment or a longer theorem name is no declaration", () => {
    const title = "one offer has one winner";
    const said = (source: string) => declares("a.test.ts", source, title);
    expect(said(`test("${title}", async () => {`)).toBe(true);
    expect(said(`  test(\n    "${title}",`)).toBe(true);
    expect(said(`test(\`\${name} ${title}\`, () => {`)).toBe(true);
    expect(said(`test("${title}, sometimes", () => {`)).toBe(false);
    expect(said(`// test("${title}")`)).toBe(false);
    expect(declares("M.lean", "theorem holder' : a", "theorem holder")).toBe(
      false,
    );
  });

  // A renamed or removed test means its figure has to be checked again.
  test.each(all)("$figure: $file has '$holds'", ({ file, holds }) => {
    const source = readFileSync(join(repoRoot, file), "utf8");
    expect(declares(file, source, holds)).toBe(true);
  });
});
