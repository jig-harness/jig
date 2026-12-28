/** What the checks that use the built site in a browser share: the site on
 * loopback, and the browser. */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";

export const dist = join(import.meta.dirname, "../dist");

export function serve() {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const path = join(dist, decodeURIComponent(pathname));
      const file =
        existsSync(path) && statSync(path).isDirectory()
          ? join(path, "index.html")
          : path;
      return existsSync(file)
        ? new Response(Bun.file(file))
        : new Response("missing", { status: 404 });
    },
  });
}

/** Chromium from JIG_CHROMIUM, or Chrome or Chromium on PATH. */
export const launch = () =>
  chromium.launch({
    executablePath:
      process.env.JIG_CHROMIUM ??
      Bun.which("google-chrome") ??
      Bun.which("chromium") ??
      chromium.executablePath(),
  });
