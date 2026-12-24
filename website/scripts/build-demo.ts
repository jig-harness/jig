// Builds the live demo of the dashboard into public/dashboard/demo/app/: the
// dashboard of packages/app as it is, its own page and styles, and the script
// that answers it (src/demo/frame.ts). Runs before `astro build` and
// `astro dev`; the output is not in Git. Needs the repository's root install.
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cli } from "../../lib/cli.ts";

const root = join(import.meta.dirname, "../..");
const website = join(root, "website");
const FRAME = fileURLToPath(new URL("../src/demo/frame.ts", import.meta.url));
const FRAME_STYLES = fileURLToPath(
  new URL("../src/demo/frame.css", import.meta.url),
);
export const demoDir = join(website, "public/dashboard/demo/app");

class DemoBuildError extends Error {
  override name = "DemoBuildError";
}

/** Each edit must find its text once, so a change to the dashboard's page
 * fails here and not on the site. */
const EDITS: readonly (readonly [from: RegExp, to: string])[] = [
  [/ {4}<link rel="manifest"[^>]*>\n/, ""],
  [/ {4}<link rel="apple-touch-icon"[^>]*>\n/, ""],
  [/ {4}<meta name="mobile-web-app-capable"[^>]*>\n/, ""],
  [/ {4}<meta name="apple-mobile-web-app-capable"[^>]*>\n/, ""],
  [/ {4}<meta name="apple-mobile-web-app-status-bar-style"[^>]*>\n/, ""],
  [/ {4}<meta name="apple-mobile-web-app-title"[^>]*>\n/, ""],
  [/ data-dashboard-build="[^"]*"/, ""],
  [/ worker-src 'self'; manifest-src 'self';/, ""],
  [/connect-src 'self' https:\/\/api\.github\.com;/, "connect-src 'none';"],
  [
    /<title>Jig<\/title>/,
    '<meta name="robots" content="noindex">\n    <title>Jig dashboard with sample data</title>',
  ],
  [
    /manrope\.ttf" as="font" type="font\/ttf"/,
    'manrope.woff2" as="font" type="font/woff2"',
  ],
  [/(styles\.css") integrity="[^"]*"/, "$1"],
  [
    /<script type="module" src="\.\/relay\.js" integrity="[^"]*"><\/script>/,
    '<script src="./frame.js"></script>\n    <script type="module" src="./relay.js"></script>',
  ],
];

export function demoPage(html: string): string {
  return EDITS.reduce((page, [from, to]) => {
    if (!from.test(page))
      throw new DemoBuildError(`the dashboard's page no longer has ${from}`);
    return page.replace(from, to);
  }, html);
}

const SCRIPT = { target: "browser", format: "esm", env: "disable" } as const;

type BuildOptions = Omit<Parameters<typeof Bun.build>[0], "entrypoints">;

/** One entry in one file. Anything else stops the build, so the site never
 * goes out with a script or a stylesheet that is empty. */
export async function bundle(
  entry: string,
  options: BuildOptions,
): Promise<string> {
  const result = await Bun.build({
    ...options,
    entrypoints: [entry],
    minify: true,
    throw: false,
  });
  const [output] = result.outputs;
  if (!result.success || !output)
    throw new DemoBuildError(result.logs.map(String).join("; "));
  return output.text();
}

/** The protocol's types and checks are generated, not kept in Git. */
function generateProtocol() {
  const { exitCode, stderr } = Bun.spawnSync(["bun", "scripts/generate.ts"], {
    cwd: join(root, "packages/protocol"),
  });
  if (exitCode !== 0) throw new DemoBuildError(stderr.toString());
}

export async function buildDemo(out = demoDir): Promise<void> {
  generateProtocol();
  // It reads the generated protocol, so it loads once that is there.
  const { buildPackage } = await import(
    "../../tools/packages/build-package.ts"
  );
  const built = join(website, "node_modules/.cache/jig-demo");
  await buildPackage(root, "packages/app", built);
  const read = (file: string) => readFileSync(join(built, file), "utf8");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const write = (file: string, text: string) =>
    writeFileSync(join(out, file), text);
  write("index.html", demoPage(read("relay.html")));
  write("relay.js", await bundle(join(built, "relay.js"), SCRIPT));
  write("frame.js", await bundle(FRAME, { ...SCRIPT, format: "iife" }));
  const styles = join(built, "demo.css");
  const own = readFileSync(FRAME_STYLES, "utf8");
  const font = /url\("?\.?\/?manrope\.ttf"?\)( format\("truetype"\))?/;
  if (!font.test(read("styles.css")))
    throw new DemoBuildError(
      "the dashboard's styles no longer load manrope.ttf",
    );
  writeFileSync(
    styles,
    read("styles.css").replace(font, 'url("./manrope.woff2") format("woff2")') +
      own,
  );
  write("styles.css", await bundle(styles, { external: ["*.woff2"] }));
  cpSync(
    join(website, "public/fonts/manrope.woff2"),
    join(out, "manrope.woff2"),
  );
  for (const file of ["favicon.svg", "license.third-party.txt"])
    cpSync(join(built, file), join(out, file));
}

if (import.meta.main)
  cli(async () => {
    await buildDemo();
    return 0;
  });
