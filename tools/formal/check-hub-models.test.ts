import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  editFile,
  editIndex,
  opOf,
  readIndex,
  REPO,
  ruleOf,
  scratchRoot,
} from "./hub-models/fixture.test-helper.ts";

const cli = join(import.meta.dir, "check-hub-models.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", cli, ...args],
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
}

function fresh(): string {
  const root = scratchRoot();
  roots.push(root);
  return root;
}

describe("check-hub-models", () => {
  test("--index passes on the committed index", () => {
    const proc = run(["--index", REPO]);
    expectSpawnExit(proc, 0, "index check");
    expect(proc.stdout.toString()).toContain("index complete");
  });

  test("--index fails, naming the problem, when a mapping is missing", () => {
    const root = fresh();
    editIndex(root, (i) => {
      const rule = ruleOf(i, "instance-boundary");
      rule.transitions = rule.transitions.filter((t) => t.action !== "revoke");
    });
    const proc = run(["--index", root]);
    expectSpawnExit(proc, 1, "missing mapping");
    expect(proc.stderr.toString()).toContain(
      "model action revoke has no entry in transitions",
    );
  });

  test("the whole check fails before running anything when the index is stale", () => {
    const root = fresh();
    editFile(
      root,
      "formal/quint/hub/access.qnt",
      (text) => `${text}\n// edited\n`,
    );
    const proc = run([root]);
    expectSpawnExit(proc, 1, "stale model");
    expect(proc.stderr.toString()).toContain(
      "changed since the index recorded it",
    );
  });

  test("a run with no Java is a could-not-check, never a pass", () => {
    const proc = run([REPO], { PATH: "/nonexistent" });
    expectSpawnExit(proc, 2, "no java");
    expect(proc.stderr.toString()).toContain("could not check");
  });

  test("an unknown rule name is refused", () => {
    const proc = run(["--rule", "no-such-rule", REPO]);
    expectSpawnExit(proc, 2, "unknown rule");
    expect(proc.stderr.toString()).toContain("unknown rule: no-such-rule");
  });

  test("an unknown option is a usage error", () => {
    const proc = run(["--bogus"]);
    expectSpawnExit(proc, 2, "usage");
    expect(proc.stderr.toString()).toContain("usage:");
  });

  test("--write refuses a changed specification without a reason, then records one", () => {
    const root = fresh();
    editFile(root, "design/hub-protocol/catalog-host-and-worker.md", (text) =>
      text.replace(
        "Allows hub to track host lag accurately",
        "Lets the hub track host lag accurately",
      ),
    );
    const refused = run(["--write", root]);
    expectSpawnExit(refused, 1, "write without reason");
    expect(refused.stderr.toString()).toContain("OP-HOST-02");
    const accepted = run([
      "--write",
      "--unchanged",
      "OP-HOST-02=Wording only.",
      root,
    ]);
    expectSpawnExit(accepted, 0, "write with reason");
    expect(opOf(readIndex(root), "OP-HOST-02")?.unchangedReason).toBe(
      "Wording only.",
    );
    expectSpawnExit(run(["--index", root]), 0, "index after write");
    expect(
      readFileSync(join(root, "formal/hub/index.json"), "utf8").endsWith("\n"),
    ).toBe(true);
  });

  test("--write does not replace an index the static check still rejects", () => {
    const root = fresh();
    const before = readFileSync(join(root, "formal/hub/index.json"), "utf8");
    renameSync(
      join(root, "formal/quint/hub/access.qnt"),
      join(root, "formal/quint/hub/access-moved.qnt"),
    );
    const refused = run(["--write", root]);
    expectSpawnExit(refused, 1, "write over a missing model");
    expect(refused.stderr.toString()).toContain("not written");
    expect(readFileSync(join(root, "formal/hub/index.json"), "utf8")).toBe(
      before,
    );
  });
});
