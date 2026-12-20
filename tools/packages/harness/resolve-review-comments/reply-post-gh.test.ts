/**
 * The reply POST runs the real `gh` outside the pass-guard shim directory
 * (`replyGh` in `reply-to-thread.ts`): the shims a driver installs on a pass
 * cannot read a request document on stdin, so a post routed through them is
 * refused as though it were the forge merge it cannot prove it is not — and
 * no drive round could answer a thread. The runner is proven in a child, the
 * only place the pass-guard environment may be set.
 */
import type { replyGh } from "../../../../packages/harness/src/skills/resolve-review-comments/reply-to-thread.ts";
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const REPLY_TO_THREAD = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/resolve-review-comments/reply-to-thread.ts",
);
const scratch = mkdtempSync(join(tmpdir(), "reply-post-gh-"));
const shimDir = join(scratch, "shim");
const realDir = join(scratch, "real");

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** A fake `gh` that records it ran and answers like the reply's POST target. */
function writeGh(dir: string, body: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "gh");
  writeFileSync(
    path,
    `#!/bin/sh\nprintf 'ran' > ${JSON.stringify(marker)}\n${body}\n`,
  );
  chmodSync(path, 0o755);
}

writeGh(
  shimDir,
  'echo "drive pass guard: refusing direct forge merge" >&2\nexit 2',
  join(scratch, "shim-ran"),
);
writeGh(realDir, "cat > /dev/null\necho REAL-GH", join(scratch, "real-ran"));

type Reply = Awaited<ReturnType<typeof replyGh>>;

describe("replyGh", () => {
  test("posts through the real gh outside the pass-guard shim directory", () => {
    const program = `import { replyGh } from ${JSON.stringify(REPLY_TO_THREAD)};
const r = await replyGh(
  ["api", "graphql", "--input", "-", "-q", ".data.addPullRequestReviewThreadReply.comment.url"],
  { stdin: JSON.stringify({ query: "mutation($threadId:ID!){ addPullRequestReviewThreadReply(input:{}){ comment{ url } } }" }) },
);
process.stdout.write(JSON.stringify([r.code, r.stdout.trimEnd(), r.stderr.trimEnd()]));`;
    const child = Bun.spawnSync([process.execPath, "-e", program], {
      env: {
        ...process.env,
        PATH: [shimDir, realDir, process.env.PATH].join(":"),
        JIG_DRIVE_PASS_SHIM_DIR: shimDir,
        JIG_GITHUB_TRANSPORT: "gh",
        GH_TOKEN: "reply-post-gh-test",
        JIG_HOME: join(scratch, "jig-home"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(child, 0);
    // The post reached the real binary and never the shim's refusal.
    const posted: [Reply["code"], Reply["stdout"], Reply["stderr"]] =
      JSON.parse(child.stdout.toString());
    expect(posted).toEqual([0, "REAL-GH", ""]);
    expect(existsSync(join(scratch, "real-ran"))).toBe(true);
    expect(existsSync(join(scratch, "shim-ran"))).toBe(false);
  });
});
