import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PREVIEW, type PreviewRecord } from "./preview.ts";
import { readmeOpening } from "./data/readme.ts";

const TAKE = "Run bun run preview-picture in website/.";
const publicDir = join(import.meta.dir, "../../public");
const record = JSON.parse(
  readFileSync(join(publicDir, "preview.json"), "utf8"),
) as PreviewRecord;

test("the preview picture shows the README's opening", () => {
  const readme = readFileSync(join(import.meta.dir, "../../../README.md"));
  const picture = readFileSync(join(publicDir, PREVIEW.path));
  const opening = readmeOpening(readme.toString());
  expect(PREVIEW.alt.toLowerCase()).toContain(
    opening.headline.toLowerCase().replace(/\.$/, ""),
  );
  expect(record, TAKE).toEqual({
    ...opening,
    width: PREVIEW.width,
    height: PREVIEW.height,
    sha256: createHash("sha256").update(picture).digest("hex"),
  });
});
