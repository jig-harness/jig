// What the arguments of a local run name. A workflow that acts on an existing
// pull request takes exactly one target in a handful of forms, and is given
// its canonical address; the base and the head are proven, and a pull request
// GitHub does not show refuses. A workflow that writes to the checkout takes
// free text, in which an address must name a proven repository and a number on
// its own is an item that must exist.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provenTargets } from "../../../packages/harness/src/local/admission.ts";
import { runTargets } from "../../../packages/harness/src/local/run-targets.ts";
import type { WorkflowName } from "../../../packages/harness/src/local/workflows.ts";
import { unmanagedRecordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { git } from "../../plugin/artifact.ts";
import { Estate, records, UNMANAGED } from "./github-estate.ts";

const root = mkdtempSync(join(tmpdir(), "pull-forms-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;

/** A checkout whose remotes are the given repositories of github.com. */
function checkout(...repositories: string[]): string {
  const dir = join(root, `c${count++}`);
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  for (const [index, repository] of repositories.entries())
    git(dir, [
      "remote",
      "add",
      index === 0 ? "origin" : `r${index}`,
      `https://github.com/${repository}.git`,
    ]);
  return dir;
}

interface Result {
  readonly reason: string;
  readonly args?: readonly string[];
}

/** What the arguments come to: the arguments the tool is given, or why the run is refused. */
async function outcome(
  estate: Estate,
  workflow: WorkflowName,
  args: string[],
  cwd = checkout("acme/app"),
): Promise<Result> {
  const run = runTargets({
    git: unshimmedGit() ?? "git",
    settings: undefined,
    workflow,
    args,
    cwd,
    env: { PATH: process.env.PATH, HOME: root, JIG_HOME: `${root}/.jig` },
  });
  if (!run.ok) return { reason: run.reason };
  const proof = await provenTargets(run.value.targets, () => ({
    ok: true,
    value: { github: estate.github(), stated: estate.stated() },
  }));
  return proof.ok
    ? { reason: "starts", args: run.value.args }
    : { reason: proof.reason };
}

let estate: Estate;
beforeEach(async () => {
  estate = new Estate();
  estate.registry(
    (await records(UNMANAGED)).map((tree) => ({
      ...tree,
      "repos/1003.json": unmanagedRecordText(),
    })),
  );
  estate.repository("secret", 1002);
  estate.hide("acme/secret");
});

const CANONICAL = "https://github.com/acme/app/pull/3";

describe.each(["drive-pr", "followup"] as const)("%s", (workflow) => {
  test.each(["3", "#3", "acme/app#3", "https://github.com/acme/app/pull/3"])(
    "takes %p and is given the canonical address",
    async (target) => {
      expect(await outcome(estate, workflow, [target])).toEqual({
        reason: "starts",
        args: [CANONICAL],
      });
    },
  );

  test.each([
    "PR 3",
    "PR#3",
    "pr:3",
    "https://github.com//acme/app/pull/3",
    "//pull/3",
    "https://github.com/acme/app/pulls/3",
    "https://github.com/acme/app/issues/3",
    "https://github.com/acme/app/pull/3/files",
    "http://github.com/acme/app/pull/3",
    "acme/app/pull/3",
    "acme/app",
    "0",
    "fix it",
    "",
  ])("refuses %p, and says which forms it takes", async (target) => {
    const refused = await outcome(estate, workflow, [target]);
    expect(refused.reason).toContain("owner/repo#N");
    expect(refused.args).toBeUndefined();
  });

  test("takes exactly one target", async () => {
    expect((await outcome(estate, workflow, ["3", "4"])).reason).toContain(
      "exactly one",
    );
    expect((await outcome(estate, workflow, [])).reason).toContain(
      "exactly one",
    );
  });

  test("proves the head, and refuses a pull request nothing shows", async () => {
    estate.heads.set(3, "acme/secret");
    expect((await outcome(estate, workflow, ["3"])).reason).toContain(
      "github.com/acme/secret",
    );
    estate.heads.set(3, null);
    expect((await outcome(estate, workflow, ["3"])).reason).toContain(
      "cannot be established",
    );
    estate.absent.add(3);
    expect((await outcome(estate, workflow, ["3"])).reason).toContain(
      "cannot be established",
    );
  });

  test("refuses a number alone where the checkout has two repositories", async () => {
    estate.repository("app2", 1003);
    const forked = checkout("acme/app", "acme/app2");
    expect((await outcome(estate, workflow, ["3"], forked)).reason).toContain(
      "more than one",
    );
    expect(
      (await outcome(estate, workflow, ["acme/app#3"], forked)).args,
    ).toEqual([CANONICAL]);
  });
});

test("drive-pr takes its own options and no other", async () => {
  expect(await outcome(estate, "drive-pr", ["--bots-only", "3"])).toEqual({
    reason: "starts",
    args: ["--bots-only", CANONICAL],
  });
  expect(
    (await outcome(estate, "drive-pr", ["--force", "3"])).reason,
  ).toContain("not an option of drive-pr");
  expect(
    (await outcome(estate, "followup", ["--bots-only", "3"])).reason,
  ).toContain("not an option of followup");
});

describe("do-item", () => {
  test("keeps free text, and its numbers are no targets", async () => {
    expect(
      await outcome(estate, "do-item", ["fix 3 and PR 4 by 2026-12-20, ABC-5"]),
    ).toEqual({
      reason: "starts",
      args: ["fix 3 and PR 4 by 2026-12-20, ABC-5"],
    });
  });

  test("still proves an address or owner/repo#N in it", async () => {
    for (const text of [
      "see https://github.com/acme/secret/pull/3",
      "see acme/secret#3",
    ])
      expect((await outcome(estate, "do-item", [text])).reason).toContain(
        "github.com/acme/secret",
      );
  });

  test("reads the item a number on its own is, and refuses one that does not answer", async () => {
    expect((await outcome(estate, "do-item", ["#12"])).reason).toBe("starts");
    estate.absent.add(12);
    expect((await outcome(estate, "do-item", ["#12"])).reason).toContain(
      "issue 12 cannot be read",
    );
    estate.absent.add(13);
    expect((await outcome(estate, "do-item", ["13"])).reason).toContain(
      "issue 13 cannot be read",
    );
  });
});

describe("resolve-review-comments", () => {
  const workflow = "resolve-review-comments";

  test.each(["3", "#3", "acme/app#3", CANONICAL])(
    "takes %p and is given the number",
    async (target) => {
      expect(await outcome(estate, workflow, ["--dry-run", target])).toEqual({
        reason: "starts",
        args: ["--dry-run", "3"],
      });
    },
  );

  test("refuses to pass an explicit pull number in an ambiguous checkout", async () => {
    const dir = checkout("acme/app", "acme/second");
    estate.repository("second", 1002);
    expect(
      (await outcome(estate, workflow, ["acme/app#3"], dir)).reason,
    ).toContain("more than one");
  });

  test("works on the branch's own pull request when none is named", async () => {
    expect(await outcome(estate, workflow, ["--bots-only"])).toEqual({
      reason: "starts",
      args: ["--bots-only"],
    });
    expect((await outcome(estate, workflow, ["3", "4"])).reason).toContain(
      "exactly one",
    );
  });

  test("refuses a pull request of another repository, and one whose head nothing shows", async () => {
    estate.repository("app2", 1003);
    expect((await outcome(estate, workflow, ["acme/app2#3"])).reason).toContain(
      "not one of acme/app2",
    );
    estate.heads.set(3, "acme/secret");
    expect((await outcome(estate, workflow, ["3"])).reason).toContain(
      "github.com/acme/secret",
    );
  });
});

describe.each([
  "plan-epic",
  "accept-epic",
  "work-batch",
  "file-issue",
  "decide",
  "explain",
  "jig",
] as const)("%s", (workflow) => {
  test("reads the item it names, and refuses one that does not answer", async () => {
    expect((await outcome(estate, workflow, ["#12"])).reason).toBe("starts");
    estate.absent.add(12);
    expect((await outcome(estate, workflow, ["#12"])).reason).toContain(
      "issue 12 cannot be read",
    );
  });

  test("still proves an address or owner/repo#N in its words", async () => {
    for (const text of [
      "see https://github.com/acme/secret/issues/3",
      "see acme/secret#3",
    ])
      expect((await outcome(estate, workflow, [text])).reason).toContain(
        "github.com/acme/secret",
      );
  });
});

test("the budget and the limit of work-batch are no items", async () => {
  estate.absent.add(8);
  expect(await outcome(estate, "work-batch", ["#12", "--budget", "8"])).toEqual(
    { reason: "starts", args: ["#12", "--budget", "8"] },
  );
  expect((await outcome(estate, "work-batch", ["#12", "8"])).reason).toContain(
    "issue 8 cannot be read",
  );
});

describe.each([
  "resolve-conflicts",
  "review",
  "fix-ci",
  "change-areas",
  "changelog",
  "reflect",
  "review-reflections",
  "audit",
  "priorities",
  "adr",
  "docs",
  "code-stats",
  "descar",
  "design-brief-builder",
  "red-team",
  "orchestrate",
] as const)("%s", (workflow) => {
  test("keeps the skill's own arguments as they are", async () => {
    for (const args of [
      [],
      ["origin/main"],
      ["src/app", "App.Web/Pages/Home.cs", "--tier=2"],
      ["12345678"],
      ["--branch", "feature/x"],
    ])
      expect(await outcome(estate, workflow, args)).toEqual({
        reason: "starts",
        args,
      });
  });

  test("proves the pull request it names, head included", async () => {
    for (const args of [
      ["#3"],
      ["--pr", "3"],
      ["--pr=3"],
      ["acme/app#3"],
      [CANONICAL],
    ]) {
      estate.heads.delete(3);
      expect((await outcome(estate, workflow, args)).reason).toBe("starts");
      estate.heads.set(3, "acme/secret");
      expect((await outcome(estate, workflow, args)).reason).toContain(
        "github.com/acme/secret",
      );
    }
  });

  test("still proves an address or owner/repo#N", async () => {
    for (const text of [
      "https://github.com/acme/secret/pull/3",
      "github.com/acme/secret/pull/3",
      "acme/secret#3",
    ])
      expect((await outcome(estate, workflow, [text])).reason).toContain(
        "github.com/acme/secret",
      );
  });
});
