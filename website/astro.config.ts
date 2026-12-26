import { fileURLToPath } from "node:url";
import { defineConfig } from "astro/config";
import { markdownOptions } from "./src/lib/markdown-options.ts";
import { SITE_ORIGIN } from "./src/lib/origin.ts";
import { installableAt, VERSION_VARIABLE } from "./src/lib/repository.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const installable = installableAt(
  repoRoot,
  fileURLToPath(
    new URL("node_modules/.cache/jig-installable", import.meta.url),
  ),
  process.env[VERSION_VARIABLE],
);

// A static site: every page is rendered at build time from the repository's
// own documents, so a document change shows up on the next build.
export default defineConfig({
  site: SITE_ORIGIN,
  trailingSlash: "always",
  markdown: markdownOptions({ root: repoRoot, installable }),
  // Pages read the repository's files at build time; bundling moves their
  // modules, so they get the repository's folders from here.
  vite: {
    define: {
      "import.meta.env.JIG_REPO_ROOT": JSON.stringify(repoRoot),
      "import.meta.env.JIG_INSTALLABLE": JSON.stringify(installable ?? null),
    },
    // No script or picture is written into a page, so the content security
    // policy can name the few that are (worker/headers.ts).
    build: { assetsInlineLimit: 0 },
  },
});
