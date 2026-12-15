import { expect, test } from "bun:test";
import { buildPage } from "../build";

test("the standalone page embeds its script, styles, images, font and licences", async () => {
  const page = await buildPage();
  expect(page).toContain('<div id="root"></div><script>');
  expect(page).toContain("data:image/svg+xml;base64,");
  expect(page).toContain("data:font/ttf;base64,");
  expect(page).toContain("Manrope Project Authors");
  expect(page).toContain("lucide-LICENSE.txt");
  expect(page).not.toMatch(/<(script|link) [^>]*(src|href)="https?:/);
});
