// Every way an argument can name a pull request has its head repository
// proven: an address, a short name, a number on its own, and the forms of
// an issue that GitHub also shows as a pull request. A number that is no pull
// request is an issue's and starts the run.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provenTargets } from "../../../packages/harness/src/local/admission.ts";
import { runTargets } from "../../../packages/harness/src/local/run-targets.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { git } from "../../plugin/artifact.ts";
import { Estate, records, UNMANAGED } from "./github-estate.ts";

const root = mkdtempSync(join(tmpdir(), "pull-forms-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;

/** A checkout whose only remote is the repository `acme/app`. */
function checkout(): string {
  const dir = join(root, `c${count++}`);
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["remote", "add", "origin", "https://github.com/acme/app.git"]);
  return dir;
}

/** Why the arguments cannot be proven, or "starts". */
async function outcome(estate: Estate, args: string[]): Promise<string> {
  const targets = runTargets({
    git: unshimmedGit() ?? "git",
    settings: undefined,
    args,
    cwd: checkout(),
    env: { PATH: process.env.PATH, HOME: root, JIG_HOME: `${root}/.jig` },
  });
  if (!targets.ok) return targets.reason;
  const proof = await provenTargets(targets.value, () => ({
    ok: true,
    value: { github: estate.github(), registries: [] },
  }));
  return proof.ok ? "starts" : proof.reason;
}

describe("a pull request whose head nothing shows", () => {
  let estate: Estate;
  beforeEach(async () => {
    estate = new Estate();
    estate.registry(await records(UNMANAGED));
    estate.repository("secret", 1002);
    estate.hide("acme/secret");
    estate.heads.set(3, "acme/secret");
  });

  test.each([
    "https://github.com/acme/app/pull/3",
    "https://github.com/acme/app/pulls/3",
    "https://github.com/acme/app/issues/3",
    "acme/app/pull/3",
    "acme/app/issues/3",
    "acme/app#3",
    "#3",
    "3",
    "PR 3",
    "fix pull 3 today.",
  ])("refuses for %p", async (argument) => {
    expect(await outcome(estate, [argument])).toContain(
      "github.com/acme/secret",
    );
  });

  test("a number that is no pull request starts", async () => {
    expect(await outcome(estate, ["4", "#5", "acme/app#6"])).toBe("starts");
  });

  test("words and dates hold no number to look up", async () => {
    expect(await outcome(estate, ["fix 2026-12-20 v1.2.3 ABC-3"])).toBe(
      "starts",
    );
  });

  test("too many numbers refuse", async () => {
    const many = Array.from({ length: 11 }, (_, n) => String(n + 10));
    expect(await outcome(estate, many)).toContain("more than 10 numbers");
  });
});
