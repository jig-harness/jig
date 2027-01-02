// Scope: the two lists of operations a release is judged by, both written from
// what is there: what `jig` offers (packages/harness/src/operations.ts) and
// what the plugin needs (plugin/runtime/operations.json). A plugin that asks for
// more than `jig` offers is refused, so a list kept by hand would refuse the
// wrong set or miss one.
//
//   bun tools/packages/release/operations.ts          write both
//   bun tools/packages/release/operations.ts --check  exit 1 when one is stale
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli } from "../../../lib/cli.ts";
import { repoFiles } from "../../../lib/files.ts";
import { everyScript } from "../../../packages/harness/src/skills/run.ts";
import { isShipped } from "../../plugin/artifact.ts";

const ROOT = resolve(import.meta.dir, "../../..");
export const OFFERED_FILE = "packages/harness/src/operations.ts";
export const NEEDED_FILE = "plugin/runtime/operations.json";

/** What the launcher itself asks of any harness. */
const HANDSHAKE = "harness.handshake";
const scriptOperation = (script: string): string => `skill.${script}`;

/** How a text of the plugin starts a script: through the launcher, or named in short as `skill docs check-deferrals`. */
const IN_TEXT =
  /(?:standalone-harness\.ts"?(?: --)? |`)skill (?:--cwd "[^"\n]*" )?([a-z-]+) ([\w-]+)/g;
/** How the plugin's own code does. */
const IN_CODE = /\bskillArgv\(\s*"([a-z-]+)",\s*"([\w-]+)"/g;

/** Every operation the files of a plugin start, each `text` by its path below the plugin. */
export function neededIn(
  files: Iterable<{ readonly path: string; readonly text: string }>,
): string[] {
  const needed = new Set([HANDSHAKE]);
  for (const { path, text } of files)
    for (const [, skill, script] of text.matchAll(
      path.endsWith(".ts") ? IN_CODE : IN_TEXT,
    ))
      needed.add(scriptOperation(`${skill}.${script}`));
  return [...needed].sort();
}

/** What the plugin's shipped files start. */
const neededOperations = (root: string): string[] =>
  neededIn(
    repoFiles(join(root, "plugin"))
      .filter((path) => isShipped(`plugin/${path}`))
      .filter((path) => /\.(?:md|ya?ml|json|ts)$/.test(path))
      .map((path) => ({
        path,
        text: readFileSync(join(root, "plugin", path), "utf8"),
      })),
  );

const MARK = "// Every script of a skill, written by";

/** The harness's list with the scripts it holds now; what stands above the mark is kept. */
async function offeredText(root: string): Promise<string> {
  const now = readFileSync(join(root, OFFERED_FILE), "utf8");
  const scripts = (await everyScript()).map(
    (script) => `  ${JSON.stringify(scriptOperation(script))},\n`,
  );
  return `${now.slice(0, now.indexOf(MARK))}${MARK}\n// tools/packages/release/operations.ts.\nconst SCRIPTS = [\n${scripts.join("")}] as const;\n`;
}

/** Both files as they should be. */
export async function operationFiles(
  root = ROOT,
): Promise<readonly { readonly path: string; readonly text: string }[]> {
  return [
    { path: OFFERED_FILE, text: await offeredText(root) },
    {
      path: NEEDED_FILE,
      text: `${JSON.stringify({ requires: neededOperations(root) }, null, 2)}\n`,
    },
  ];
}

if (import.meta.main)
  cli(async () => {
    const isCheck = process.argv.includes("--check");
    let stale = 0;
    for (const { path, text } of await operationFiles()) {
      if (readFileSync(join(ROOT, path), "utf8") === text) continue;
      stale += 1;
      if (isCheck)
        console.error(
          `${path} is stale: run bun tools/packages/release/operations.ts`,
        );
      else writeFileSync(join(ROOT, path), text);
    }
    return isCheck && stale > 0 ? 1 : 0;
  });
