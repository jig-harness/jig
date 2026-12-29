/** From website/: bun run preview-picture
 * Takes the picture that stands beside a link to the site in a chat: the home
 * page's opening, from the built files. Needs Chromium (JIG_CHROMIUM or
 * Chrome on PATH). The browser gets files of the built site only.
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { cli } from "../../lib/cli.ts";
import { readmeOpening } from "../src/lib/data/readme.ts";
import { SITE_ORIGIN } from "../src/lib/origin.ts";
import { PREVIEW, type PreviewRecord } from "../src/lib/preview.ts";

const website = join(import.meta.dirname, "..");
const dist = join(website, "dist");
const publicDir = join(website, "public");

/** A picture has nothing to press, so the menu and the buttons stay out of it.
    Transparent, because a hidden caption still shows its current step. */
const FRAME = `
  header nav, header button, header a[href^="https:"], .actions, .cost,
  .scene .caption, .scene .hint { opacity: 0 !important; }
  .hero, .hero .stage { min-height: 550px !important; border: 0 !important; }
`;

cli(async () => {
  const opening = readmeOpening(
    await readFile(join(website, "../README.md"), "utf8"),
  );
  const browser = await chromium.launch({
    executablePath:
      process.env.JIG_CHROMIUM ??
      Bun.which("google-chrome") ??
      Bun.which("chromium") ??
      chromium.executablePath(),
  });
  try {
    const { width, height } = PREVIEW;
    const page = await browser.newPage({
      viewport: { width, height },
      reducedMotion: "reduce",
      colorScheme: "dark",
    });
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== SITE_ORIGIN) return route.abort();
      const path = join(
        dist,
        url.pathname,
        url.pathname.endsWith("/") ? "index.html" : "",
      );
      return (await Bun.file(path).exists())
        ? route.fulfill({ path })
        : route.fulfill({ status: 404 });
    });
    await page.goto(`${SITE_ORIGIN}/`);
    await page.evaluate(() => document.fonts.ready);
    await page.addStyleTag({ content: FRAME });
    const picture = await page.screenshot({
      animations: "disabled",
      type: "jpeg",
      quality: 88,
    });
    const record: PreviewRecord = {
      ...opening,
      width,
      height,
      sha256: createHash("sha256").update(picture).digest("hex"),
    };
    await writeFile(join(publicDir, PREVIEW.path), picture);
    await writeFile(
      join(publicDir, "preview.json"),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  } finally {
    await browser.close();
  }
  return 0;
});
