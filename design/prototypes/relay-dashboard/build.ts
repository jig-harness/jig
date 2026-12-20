import controls from "./src/controls.css" with { type: "text" };
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import picker from "./src/picker.css" with { type: "text" };
import repoIcon from "./src/repo-icon.css" with { type: "text" };
import personal from "./src/personal.css" with { type: "text" };
import profile from "./src/profile.css" with { type: "text" };
import { cli } from "../../../lib/cli.ts";
import activity from "./src/activity.css" with { type: "text" };
import commands from "./src/commands.css" with { type: "text" };
import queue from "./src/queue.css" with { type: "text" };
import base from "./src/base.css" with { type: "text" };
import health from "./src/health.css" with { type: "text" };
import inbox from "./src/inbox.css" with { type: "text" };
import merge from "./src/merge.css" with { type: "text" };
import work from "./src/work.css" with { type: "text" };

export async function buildPage() {
  const root = import.meta.dir;
  const assets = join(root, "assets");
  const result = await Bun.build({
    entrypoints: [require.resolve("./src/main.tsx")],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    return null;
  }
  const styles = [
    base,
    health,
    inbox,
    merge,
    work,
    activity,
    queue,
    commands,
    profile,
    personal,
    repoIcon,
    controls,
    picker,
  ];
  const encoded = async (path: string) =>
    Buffer.from(await Bun.file(path).arrayBuffer()).toString("base64");
  const script = (await result.outputs[0].text()).replaceAll(
    "</script",
    "<\\/script",
  );
  const licenses = await Promise.all(
    (await readdir(assets))
      .filter((n) => n.endsWith("LICENSE.txt"))
      .sort()
      .map(async (n) => `${n}\n${await Bun.file(join(assets, n)).text()}`),
  );
  const favicon = await encoded(
    join(root, "../../../website/public/favicon.svg"),
  );
  const font = await encoded(join(assets, "face.ttf"));
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Jig · Operations</title><link rel="icon" href="data:image/svg+xml;base64,${favicon}"><style>@font-face{font-family:Manrope;src:url(data:font/ttf;base64,${font});font-weight:200 800}${styles.join("\n")}</style><body><div id="root"></div><script>${script}</script></body></html>
<!--
${licenses.join("\n\n")}
-->`;
}

if (import.meta.main)
  cli(async () => {
    const page = await buildPage();
    if (!page) return 1;
    await Bun.write(join(import.meta.dir, "dist/index.html"), page);
    return 0;
  });
