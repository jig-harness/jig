import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const MODULE = join(
  import.meta.dir,
  "../../../../packages/harness/src/shared/tracker/comment-author.ts",
);

// A kept answer is keyed by what `gh` would send, so one read over
// `JIG_GITHUB_GRAPHQL_URL` must never be kept for reuse elsewhere.
test("a permission read over the GraphQL endpoint is not kept", async () => {
  let asked = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      asked += 1;
      return Response.json({
        data: {
          repository: {
            collaborators: {
              edges: [{ permission: "WRITE", node: { login: "writer" } }],
            },
          },
        },
      });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "comment-author-"));
  try {
    const url = `http://127.0.0.1:${server.port}/graphql`;
    const script = `
      const { trackerCommentTrust } = await import(${JSON.stringify(MODULE)});
      for (let read = 0; read < 2; read++) {
        const trusted = trackerCommentTrust(
          { adapter: "github", team: "example/repo", instance: ${JSON.stringify(url)} },
          "#1",
        );
        console.log(await trusted({ author: "writer" }));
      }
    `;
    const child = Bun.spawn([process.execPath, "-e", script], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: dir,
        GH_TOKEN: "token-a",
        JIG_GITHUB_GRAPHQL_URL: url,
        JIG_GH_CACHE_DIR: join(dir, "gh-cache"),
        JIG_FORGE_BUDGET: "off",
      },
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    expect(stdout.trim().split("\n")).toEqual(["true", "true"]);
    expect(asked).toBe(2);
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
