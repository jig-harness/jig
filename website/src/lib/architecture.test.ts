import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIGURES, OUTAGE_EVIDENCE } from "./architecture.ts";

const repoRoot = join(import.meta.dir, "../../..");
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("the architecture page's evidence", () => {
  const all = [
    ...Object.entries(FIGURES).flatMap(([figure, { evidence }]) =>
      evidence.map((one) => ({ figure, ...one })),
    ),
    ...OUTAGE_EVIDENCE.map((one) => ({ figure: "outages", ...one })),
  ];
  // A renamed or removed test means its figure has to be checked again.
  test.each(all)("$figure: $file has '$holds'", ({ file, holds }) => {
    expect(flat(readFileSync(join(repoRoot, file), "utf8"))).toContain(
      flat(holds),
    );
  });
});
