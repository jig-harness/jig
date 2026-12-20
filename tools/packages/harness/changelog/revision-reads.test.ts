import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { checkBranch } from "../../../../packages/harness/src/skills/changelog/check.ts";
import { loadResolved } from "../../../../plugin/shared/changelog/config.ts";
import { status } from "../../../../packages/harness/src/skills/changelog/status.ts";
import { commit, git, repository } from "./scratch.ts";
import {
  changelog,
  config,
  env,
  fake,
  head,
  passed,
  plan,
} from "./tag-fixture.ts";

test("the branch check, tag plan and status read a changelog larger than 1 MiB", () => {
  const text = changelog("1.2.0") + "\n- An earlier change.\n".repeat(60_000);
  expect(Buffer.byteLength(text)).toBeGreaterThan(1024 * 1024);
  const root = repository({
    "CHANGELOG.md": text,
    ".config/jig.yaml": config(),
  });
  const sha = head(root);
  git(root, "checkout", "-qb", "work");
  commit(root, { "src/change.ts": "export {};\n" }, "branch change");
  expect(checkBranch(root, "main")).toMatchObject({
    configured: true,
    findings: [],
    skipped: null,
  });
  const hosting = fake({ [sha]: [passed("test")] });
  const tag = { tag: "v1.2.0", commit: sha };
  expect(plan(root, hosting, []).ready).toMatchObject([tag]);
  const resolved = loadResolved(root);
  if (!resolved) throw new Error("Missing changelog configuration");
  expect(status(resolved, hosting, env(), () => new Set()).tags).toMatchObject({
    known: true,
    untagged: [{ ...tag, state: "ready" }],
  });
});

test("a changelog whose blob cannot be read reports the git show failure", () => {
  const root = repository({
    "CHANGELOG.md": changelog("1.2.0"),
    ".config/jig.yaml": config(),
  });
  const oid = git(root, "rev-parse", "main:CHANGELOG.md").trim();
  rmSync(join(root, ".git", "objects", oid.slice(0, 2), oid.slice(2)));

  expect(checkBranch(root, "main").findings.join("\n")).toContain(
    "git show main:CHANGELOG.md failed: fatal: bad object",
  );
  expect(() => plan(root, fake({}), [])).toThrow(
    "git show main:CHANGELOG.md failed: fatal: bad object",
  );
});
