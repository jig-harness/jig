// The tools an agent's isolation mounts come from the base commit's mise files,
// never from the worktree a pull request's own changes may have written.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basePinnedTools } from "../../../packages/harness/src/base-pinned-tools.ts";
import { baseCommitOf } from "../../../packages/harness/src/checkout.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import type { Snapshot } from "../../../packages/harness/src/snapshot.ts";
import { git } from "./git-fixture.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function repository(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-base-pinned-tools-"));
  dirs.push(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  return dir;
}

function commit(dir: string, files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(dir, name), text);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "pins"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("reads the pins of the named commit, not of a later one or the worktree", () => {
  const dir = repository();
  const base = commit(dir, {
    ".mise.toml": '[tools]\nbiome = "2.1.3"\nnode = "22"\n',
    "mise.toml": '[tools]\nnode = "20"\n',
  });
  commit(dir, { ".mise.toml": '[tools]\nbiome = "9.9.9"\n' });
  writeFileSync(join(dir, "mise.toml"), '[tools]\nother = "1.0.0"\n');
  expect(basePinnedTools(join(dir, ".git"), base)).toEqual({
    ok: true,
    tools: [
      { name: "biome", version: "2.1.3", source: ".mise.toml" },
      { name: "node", version: "22", source: ".mise.toml" },
    ],
  });
});

test("names no tool for a commit without mise files and refuses a linked one", () => {
  const dir = repository();
  const plain = commit(dir, { "a.txt": "one\n" });
  expect(basePinnedTools(join(dir, ".git"), plain)).toEqual({
    ok: true,
    tools: [],
  });
  writeFileSync(join(dir, "outside.toml"), '[tools]\nbiome = "1"\n');
  symlinkSync("outside.toml", join(dir, ".mise.toml"));
  const linked = commit(dir, {});
  expect(basePinnedTools(join(dir, ".git"), linked)).toMatchObject({
    ok: false,
    reason: expect.stringContaining(".mise.toml at "),
  });
});

test("follow-up takes pins from the merge commit", () => {
  const baseSha = "a".repeat(40);
  const mergeSha = "b".repeat(40);
  const order = { kind: "followup.execute", payload: { mergeSha } } as Order;
  const snapshot = { pr: { baseSha, mergeSha } } as Snapshot;
  expect(baseCommitOf(order, snapshot)).toBe(mergeSha);
});
