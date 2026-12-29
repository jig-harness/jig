import { describe, expect, it } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const root = join(import.meta.dir, "../../../..");
const coreDir = "packages/harness/src/shared/tracker/jira/core";
const coreEntry = `${coreDir}/index.ts`;

/** The modules the pure core may never import or reach. */
const FORBIDDEN_MODULE = /^(?:node:)?(?:fs|os|child_process|process)$/;

/** Functions the entry exports; the type check holds each name to it. */
const CORE_FUNCTIONS = [
  "markdownToAdf",
  "jiraModel",
  "jiraClient",
  "jiraQuotaWindow",
] as const satisfies readonly (keyof typeof import("../../../../packages/harness/src/shared/tracker/jira/core/index.ts"))[];

const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

describe("the pure Jira core", () => {
  it("reaches no node:fs, node:os or process access", async () => {
    const built = await Bun.build({
      entrypoints: [join(root, coreEntry)],
      target: "bun",
      format: "esm",
      metafile: true,
    });
    expect(built.success).toBe(true);
    const inputs = Object.keys(built.metafile?.inputs ?? {});
    const relative = inputs.map((path) => path.replace(`${root}/`, ""));

    // Every module under core/ is reachable from the entry, so none escapes
    // this check by not being re-exported.
    const coreFiles = readdirSync(join(root, coreDir))
      .filter((name) => name.endsWith(".ts") && name !== "index.ts")
      .map((name) => `${coreDir}/${name}`);
    expect(coreFiles.length).toBeGreaterThan(10);
    expect(coreFiles.filter((file) => !relative.includes(file))).toEqual([]);

    const forbiddenImports: string[] = [];
    const forbiddenAccess: string[] = [];
    for (const [file, input] of Object.entries(built.metafile?.inputs ?? {})) {
      for (const imported of input.imports ?? []) {
        const path = "original" in imported ? imported.original : imported.path;
        if (FORBIDDEN_MODULE.test(path))
          forbiddenImports.push(`${file} imports ${path}`);
      }
    }
    for (const file of relative) {
      const text = stripComments(await Bun.file(join(root, file)).text());
      const match = /\bprocess\b|\bBun\s*\.|\bhomedir\s*\(/.exec(text);
      if (match !== null) forbiddenAccess.push(`${file} uses ${match[0]}`);
    }
    expect(forbiddenImports).toEqual([]);
    expect(forbiddenAccess).toEqual([]);

    const output = await built.outputs[0]?.text();
    expect(output ?? "").not.toMatch(/node:(?:fs|os)|\bprocess\.|\bBun\./);
  });

  it("loads with node:fs and node:os forbidden", () => {
    const script = `
      const FORBIDDEN = /^(?:node:)?(?:fs|os|child_process|process)$/;
      Bun.plugin({
        name: "forbid-runtime",
        setup(build) {
          build.onResolve({ filter: /./ }, (args) => {
            if (FORBIDDEN.test(args.path))
              throw new Error("forbidden module " + args.path);
          });
        },
      });
      const core = await import(${JSON.stringify(join(root, coreEntry))});
      const names = ${JSON.stringify(CORE_FUNCTIONS)};
      console.log(JSON.stringify(names.map((name) => typeof core[name])));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    expectSpawnExit(run, 0, "the Jira core loaded with node:fs forbidden");
    expect(JSON.parse(run.stdout.toString().trim())).toEqual(
      CORE_FUNCTIONS.map(() => "function"),
    );
  });
});
