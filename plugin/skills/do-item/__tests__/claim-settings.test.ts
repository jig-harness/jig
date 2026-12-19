/** The claim settings a repository's `do_item` section sets. */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimPlanBlockFromDefaultBranch,
  claimFactoryIdentityFromDefaultBranch,
  claimSettingsFromDefaultBranch,
  claimSettingsOf,
} from "../../../shared/pickup/claim-settings.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

/** A clone whose default branch holds `committed` as `.config/jig.yaml`. */
function clone(committed: string): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-claim-settings-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, ".config"));
  writeFileSync(join(dir, ".config", "jig.yaml"), committed);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(
    dir,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
  );
  return dir;
}

describe("claimSettingsOf", () => {
  it("keeps today's claim when nothing is set", () => {
    for (const overlay of [null, {}, { do_item: {} }, { do_item: null }])
      expect(claimSettingsOf(overlay)).toEqual({
        claimFrom: null,
        claimMarker: false,
        overrideLabel: null,
      });
  });

  it("reads claim_from and claim_marker", () => {
    expect(
      claimSettingsOf({
        do_item: { claim_from: ["todo", "backlog"], claim_marker: true },
      }),
    ).toEqual({
      claimFrom: ["todo", "backlog"],
      claimMarker: true,
      overrideLabel: null,
    });
  });

  it("refuses a claim_from the claim cannot use", () => {
    for (const value of [
      [],
      "todo",
      ["ready"],
      ["todo", "todo"],
      ["in_progress"],
      ["todo", "pr_open"],
      ["blocked"],
      ["todo", "blocked"],
    ])
      expect(() => claimSettingsOf({ do_item: { claim_from: value } })).toThrow(
        "do_item.claim_from",
      );
  });

  it("refuses a claim_marker that is not true or false", () => {
    expect(() => claimSettingsOf({ do_item: { claim_marker: "yes" } })).toThrow(
      "do_item.claim_marker",
    );
  });
});

describe("do_item.override_label", () => {
  it("is unset by default and read as the label's name", () => {
    expect(claimSettingsOf({ do_item: {} }).overrideLabel).toBeNull();
    expect(
      claimSettingsOf({ do_item: { override_label: "started-early" } })
        .overrideLabel,
    ).toBe("started-early");
  });

  it("refuses a value that is not a label's name", () => {
    for (const value of ["", "  ", 3, ["a"]])
      expect(() =>
        claimSettingsOf({ do_item: { override_label: value } }),
      ).toThrow("do_item.override_label");
  });

  it("is read from the default branch, never the working tree", async () => {
    const dir = clone("do_item:\n  override_label: started-early\n");
    expect(
      await claimSettingsFromDefaultBranch(dir, {
        do_item: { override_label: "other" },
      }),
    ).toMatchObject({ ok: true, value: { overrideLabel: "started-early" } });
    const unset = clone("do_item:\n  claim_marker: true\n");
    expect(
      await claimSettingsFromDefaultBranch(unset, {
        do_item: { override_label: "other" },
      }),
    ).toMatchObject({ ok: true, value: { overrideLabel: null } });
  });
});

describe("claimSettingsFromDefaultBranch", () => {
  it("keeps the restriction the default branch sets, whatever the working tree sets", async () => {
    const dir = clone("do_item:\n  claim_from: [todo]\n");
    const out = await claimSettingsFromDefaultBranch(dir, {
      do_item: { claim_from: ["backlog"], claim_marker: true },
    });
    expect(out).toEqual({
      ok: true,
      value: { claimFrom: ["todo"], claimMarker: false, overrideLabel: null },
    });
  });

  it("never drops a restriction when the other field is unset or unusable", async () => {
    const unset = clone("do_item:\n  claim_from: [todo]\n");
    expect(await claimSettingsFromDefaultBranch(unset, null)).toEqual({
      ok: true,
      value: { claimFrom: ["todo"], claimMarker: false, overrideLabel: null },
    });
    const bad = clone("do_item:\n  claim_from: [todo]\n  claim_marker: 3\n");
    await expect(claimSettingsFromDefaultBranch(bad, null)).rejects.toThrow(
      "do_item.claim_marker",
    );
  });

  it("refuses a working tree that sets either field when the default branch cannot be read", async () => {
    const dir = clone("do_item: [unclosed\n");
    for (const section of [
      { claim_from: ["todo"] },
      { claim_marker: true },
      { override_label: "started-early" },
    ]) {
      const out = await claimSettingsFromDefaultBranch(dir, {
        do_item: section,
      });
      expect(out.ok).toBe(false);
    }
    expect(await claimSettingsFromDefaultBranch(dir, null)).toEqual({
      ok: true,
      value: { claimFrom: null, claimMarker: false, overrideLabel: null },
    });
  });
});

describe("claimPlanBlockFromDefaultBranch", () => {
  it("reads the block the default branch names", async () => {
    const dir = clone("do_item:\n  execution_plan_block: gated-plan\n");
    expect(await claimPlanBlockFromDefaultBranch(dir)).toEqual({
      ok: true,
      value: "gated-plan",
    });
  });

  it("refuses when the default branch cannot be read, whatever the working tree sets", async () => {
    const dir = clone("do_item: [unclosed\n");
    expect((await claimPlanBlockFromDefaultBranch(dir)).ok).toBe(false);
  });
});

describe("claimFactoryIdentityFromDefaultBranch", () => {
  it("reads the committed factory identity rather than a working-tree replacement", async () => {
    const dir = clone("dispatch:\n  identity: factory\n");
    writeFileSync(
      join(dir, ".config", "jig.yaml"),
      "dispatch:\n  identity: stranger\n",
    );
    expect(await claimFactoryIdentityFromDefaultBranch(dir)).toEqual({
      ok: true,
      value: "factory",
    });
  });
  it("refuses an absent or unreadable default-branch identity", async () => {
    for (const source of ["dispatch: {}\n", "dispatch: [unclosed\n"])
      expect(
        (await claimFactoryIdentityFromDefaultBranch(clone(source))).ok,
      ).toBe(false);
  });
});
