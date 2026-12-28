/** From the repository root: bun website/scripts/dashboard-stills.ts
 * Takes the four pictures that stand where the live dashboard loads: the
 * demo's own first screen, on a desktop and a phone, dark and light. Needs the
 * root install, Chromium (JIG_CHROMIUM or Chrome on PATH) and cwebp. The
 * browser gets files of the demo only, so no hub or credentials are needed.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright-core";
import { cli } from "../../lib/cli.ts";
import { buildDemo } from "./build-demo.ts";
import {
  MANIFEST,
  type Screen,
  STILLS,
  type StillsRecord,
  digest,
  sampleDigest,
  stillName,
  stillsDir,
  themes,
} from "./stills.ts";

const origin = "https://jig-dashboard.example";
const APP = "/dashboard/demo/app/";

class StillError extends Error {
  override name = "StillError";
}

/** A page with nothing but the hub of the demo and one frame. */
async function hostPage(scratch: string): Promise<string> {
  const entry = join(scratch, "host.ts");
  const from = (path: string) =>
    JSON.stringify(join(import.meta.dirname, "../..", path));
  await writeFile(
    entry,
    `import { DemoHub } from ${from("website/src/demo/hub.ts")};
import { relayHref } from ${from("packages/app/src/routes.ts")};
const hub = new DemoHub();
window.jigDemo = { hub };
const [screen, theme] = location.pathname.slice(1).split("-");
document.documentElement.dataset.theme = theme;
const frame = document.createElement("iframe");
frame.src = ${JSON.stringify(APP)} + (screen === "desktop"
  ? relayHref("work", hub.question?.workId)
  : relayHref("inbox", hub.question?.inboxId));
document.body.append(frame);`,
  );
  const built = await Bun.build({ entrypoints: [entry], target: "browser" });
  const script = await built.outputs[0]?.text();
  if (!script) throw new StillError(built.logs.map(String).join("; "));
  return `<!doctype html><style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style><body><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
}

async function onlyTheDemo(
  context: BrowserContext,
  host: string,
  files: string,
) {
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith(APP))
      return route.fulfill({ contentType: "text/html", body: host });
    const path = join(files, url.pathname.slice(APP.length) || "index.html");
    return (await Bun.file(path).exists())
      ? route.fulfill({ path })
      : route.fulfill({ status: 404 });
  });
}

function encode(png: string, webp: string) {
  const { exitCode, stderr } = Bun.spawnSync([
    ...["cwebp", "-quiet", "-q", "84", "-sharp_yuv"],
    ...[png, "-o", webp],
  ]);
  if (exitCode !== 0) throw new StillError(stderr.toString());
}

cli(async () => {
  if (!Bun.which("cwebp"))
    throw new StillError("Install cwebp to encode the pictures");
  const scratch = await mkdtemp(join(tmpdir(), "jig-dashboard-stills-"));
  const files = join(scratch, "app");
  await buildDemo(files);
  const host = await hostPage(scratch);
  const browser = await chromium.launch({
    executablePath:
      process.env.JIG_CHROMIUM ??
      Bun.which("google-chrome") ??
      Bun.which("chromium") ??
      chromium.executablePath(),
  });
  try {
    const stills: Record<string, string> = {};
    for (const screen of ["desktop", "phone"] satisfies Screen[])
      for (const theme of themes) {
        const { width, height, scale } = STILLS[screen];
        const context = await browser.newContext({
          viewport: { width, height },
          deviceScaleFactor: scale,
          reducedMotion: "reduce",
          locale: "en-US",
          timezoneId: "UTC",
        });
        await onlyTheDemo(context, host, files);
        const page = await context.newPage();
        await page.goto(`${origin}/${screen}-${theme}`);
        await page.locator("iframe[data-ready]").waitFor();
        await page.evaluate(() => document.fonts.ready);
        await Bun.sleep(600);
        const png = join(scratch, "still.png");
        await page.screenshot({ path: png, animations: "disabled" });
        const name = stillName(screen, theme);
        encode(png, join(stillsDir, name));
        stills[name] = digest(await readFile(join(stillsDir, name)));
        await context.close();
        console.log(name);
      }
    const record: StillsRecord = {
      taken: new Date().toISOString().slice(0, 10),
      sample: sampleDigest(),
      stills,
    };
    await writeFile(
      join(stillsDir, MANIFEST),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  } finally {
    await browser.close();
    await rm(scratch, { recursive: true, force: true });
  }
  return 0;
});
