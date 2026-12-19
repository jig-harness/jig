/** The machine file's `drive`: a configuration-only name for the `rearm` stage, in `repositories[].stages`, `accounts[].stages` and `dispatch.local.yaml`. */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectRefused, parsed } from "./account-fixtures.ts";
import { serves } from "../../shared/machine-file/stages.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { aliasHint, STAGE_ALIASES } from "../../shared/stage-aliases.ts";

const localIt = process.platform === "win32" ? it.skip : it;

function repositoryStages(stages: string) {
  return parseMachineConfigText(
    `repositories:\n  - {path: /tmp/jig-stage-alias, stages: ${stages}}\n`,
    "dispatch.yaml",
  );
}

describe("a repository's stages", () => {
  it("reads drive as rearm", () => {
    const read = repositoryStages("[pickup, drive]");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.repositories[0]?.stages).toEqual(["pickup", "rearm"]);
  });

  for (const [value, says] of [
    [
      "[drive, rearm]",
      "names both drive and rearm, one stage: drive is a configuration name for rearm",
    ],
    [
      "[rearm, drive]",
      "names both rearm and drive, one stage: drive is a configuration name for rearm",
    ],
    ["[drive, drive]", "lists drive twice"],
    ["[rearm, rearm]", "lists rearm twice"],
    ["[deploy]", "must list distinct stages from"],
  ] as const)
    it(`refuses ${value}, naming the field`, () => {
      const read = repositoryStages(value);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.failure.reason).toContain("repositories[0].stages");
      expect(read.failure.reason).toContain(says);
    });

  it("derives the alias hint in the stages refusal from STAGE_ALIASES", () => {
    const read = repositoryStages("[deploy]");
    expect(read.ok).toBe(false);
    if (read.ok) return;
    const hint = ` (${Object.entries(STAGE_ALIASES)
      .map(([alias, stage]) => `${alias} names ${stage}`)
      .join("; ")})`;
    expect(aliasHint()).toBe(hint);
    expect(read.failure.reason).toContain(hint);
  });
});

describe("an account's stages", () => {
  it("reads drive as rearm", () => {
    const read = parsed(", stages: [drive, pickup]");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const work = read.value.accounts[0] as MachineAccount;
    expect(work.stages).toEqual(["rearm", "pickup"]);
    expect(serves(work, "rearm")).toBe(true);
    expect(serves(work, "drive")).toBe(false);
  });

  for (const [value, says] of [
    [
      "[drive, rearm]",
      "names both drive and rearm, one stage: drive is a configuration name for rearm",
    ],
    [
      "[rearm, drive]",
      "names both rearm and drive, one stage: drive is a configuration name for rearm",
    ],
    ["[drive, drive]", "lists drive twice"],
  ] as const)
    it(`refuses ${value}, naming the account`, () =>
      expectRefused("stages", value, says));
});

describe("dispatch.local.yaml stages override", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function readWithLocal(local: string) {
    const dir = mkdtempSync(join(homedir(), ".jig-stage-alias-local-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    writeFileSync(
      file,
      "accounts:\n  - {name: worker, vendor: claude, config_dir: /tmp/worker, identity: w@example.com}\n",
    );
    writeFileSync(join(dir, "dispatch.local.yaml"), local, { mode: 0o600 });
    return readMachineConfig(file);
  }

  localIt("reads drive as rearm", () => {
    const read = readWithLocal("accounts:\n  worker:\n    stages: [drive]\n");
    expect(read.ok).toBe(true);
    if (!read.ok || !read.value) return;
    expect(read.value.localProblem).toBeUndefined();
    expect(read.value.accounts[0]?.stages).toEqual(["rearm"]);
  });

  for (const [value, says] of [
    ["[drive, rearm]", "names both drive and rearm"],
    ["[drive, drive]", "lists drive twice"],
  ] as const)
    localIt(`refuses ${value} and falls back, naming the account`, () => {
      const read = readWithLocal(
        `accounts:\n  worker:\n    stages: ${value}\n`,
      );
      expect(read.ok).toBe(true);
      if (!read.ok || !read.value) return;
      expect(read.value.accounts[0]?.stages).toBeUndefined();
      expect(read.value.localProblem).toContain("worker");
      expect(read.value.localProblem).toContain(says);
    });
});
