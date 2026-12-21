// Scope: when the host's publisher waits for its owner. A pull request that an
// attempt opens is published at once, unless it changes a file that the base
// branch's policy protects; then it waits for the owner's approval.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type {
  EffectTry,
  Step,
} from "../../packages/dispatcher/src/effects/journal.ts";
import { effectDigest } from "../../packages/protocol/src/effect-journal.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
} from "./publisher-fixture.ts";

const POLICY = ".config/jig.yaml";
const protecting = (paths: string) =>
  `pull_requests: { publish: { protected_paths: [${paths}] } }\n`;

/** `main` holds this policy, and the attempt starts from it. */
function withPolicy(host: PublisherScratch, policy: string) {
  const baseSha = host.remote.commit(POLICY, policy);
  host.remote.git("push", "--quiet", "origin", "main");
  return host.request(host.propose(host.patch()), { baseSha });
}

/** The attempt goes into `managed`, whose policy differs from `main`'s. */
function managedBase(host: PublisherScratch, main: string, managed: string) {
  host.remote.commit(POLICY, main);
  host.remote.git("push", "--quiet", "origin", "main");
  host.remote.git("switch", "--quiet", "-c", "managed");
  const baseSha = host.remote.commit(POLICY, managed);
  host.remote.git("push", "--quiet", "origin", "managed");
  host.remote.git("checkout", "--quiet", "main");
  return host.request(host.propose(host.patch()), {
    baseSha,
    baseBranch: "managed",
  });
}

/** The publisher waited for the owner, and nothing left this host. */
async function waitsForApproval(
  host: PublisherScratch,
  request: ReturnType<PublisherScratch["request"]>,
  settings: object = {},
) {
  let waited = false;
  host.onWait(() => {
    waited = true;
    host.stop.abort();
  });
  expect(await host.start({ settings }).publish(request)).toBeUndefined();
  expect(waited).toBe(true);
  expect(host.remote.branches()).not.toContain(BRANCH);
  expect(host.forge.pulls).toEqual([]);
  expect(host.reports).toMatchObject([
    { resultKind: "proposal", approvalId: expect.any(String) },
  ]);
}

/** The publisher opened the draft at once, and asked nobody. */
async function publishesAtOnce(
  host: PublisherScratch,
  request: ReturnType<PublisherScratch["request"]>,
  settings: object = {},
) {
  host.onWait(() => {
    throw new Error("The publisher waited");
  });
  expect(await host.start({ settings }).publish(request)).toEqual({
    state: "published",
    pullRequest: 41,
  });
  expect(host.forge.pulls).toMatchObject([{ draft: true, head: BRANCH }]);
  const [proposed] = host.reports;
  expect(proposed).toMatchObject({ resultKind: "proposal" });
  expect(proposed).not.toHaveProperty("approvalId");
  expect(proposed).not.toHaveProperty("publicationPreview");
  expect(proposed?.idempotencyKey).toEndWith(":unasked");
}

test("a change to no protected file is published without approval", async () => {
  await using host = publisherScratch();
  await publishesAtOnce(host, withPolicy(host, protecting("docs/**")));
});

test("merge.protected_paths does not hold back publishing when publish.protected_paths is absent", async () => {
  await using host = publisherScratch();
  const mergeOnly =
    "pull_requests: { merge: { protected_paths: [README.md, 'packages/hub/**'] } }\n";
  await publishesAtOnce(host, withPolicy(host, mergeOnly));
});

function patchFile(
  host: PublisherScratch,
  path: string,
  content: string,
  baseSha: string,
) {
  const top = host.remote.git("rev-parse", "--show-toplevel").trim();
  const full = join(top, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  host.remote.git("add", path);
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", baseSha);
  host.remote.git("clean", "-dfq");
  return patch;
}

test("a base branch with a readable config and no publish.protected_paths protects only the fixed list", async () => {
  await using open = publisherScratch();
  await publishesAtOnce(open, withPolicy(open, "gates: { command: test }\n"));

  for (const path of [
    "plugin/skills/changelog/action.yml",
    "tools/local/action.yaml",
    ".githooks/pre-push",
    ".husky/pre-commit",
    ".claude/hooks/run.sh",
    ".codex/hooks/run.sh",
    ".cursor/hooks.json",
    "hooks/pre-commit",
    "scripts/hooks/pre-push",
    ".gitmodules",
    "CODEOWNERS",
  ]) {
    await using guarded = publisherScratch();
    const baseSha = guarded.remote.commit(POLICY, "gates: { command: test }\n");
    guarded.remote.git("push", "--quiet", "origin", "main");
    const patch = patchFile(guarded, path, "name: run\n", baseSha);
    await waitsForApproval(
      guarded,
      guarded.request(guarded.propose(patch), { baseSha }),
    );
  }
});

test("ordinary src/hooks and app/hooks source files publish without approval, while symlinks there wait", async () => {
  for (const path of [
    "src/hooks/useAuth.ts",
    "apps/web/app/hooks/useSession.tsx",
  ]) {
    await using open = publisherScratch();
    const baseSha = open.remote.commit(POLICY, "gates: { command: test }\n");
    open.remote.git("push", "--quiet", "origin", "main");
    const patch = patchFile(
      open,
      path,
      "export const useHook = () => 1;\n",
      baseSha,
    );
    await publishesAtOnce(open, open.request(open.propose(patch), { baseSha }));
  }

  for (const link of ["src/hooks/useAuth.ts", "src/hooks"]) {
    await using guarded = publisherScratch();
    const baseSha = guarded.remote.commit(POLICY, "gates: { command: test }\n");
    guarded.remote.git("push", "--quiet", "origin", "main");
    const top = guarded.remote.git("rev-parse", "--show-toplevel").trim();
    mkdirSync(join(top, dirname(link)), { recursive: true });
    symlinkSync("../.githooks", join(top, link));
    guarded.remote.git("add", link);
    const patch = guarded.remote.git("diff", "--cached", "--binary");
    guarded.remote.git("reset", "--quiet", "--hard", baseSha);
    guarded.remote.git("clean", "-dfq");
    await waitsForApproval(
      guarded,
      guarded.request(guarded.propose(patch), { baseSha }),
    );
  }

  // A module marked executable is a script that something can start.
  await using script = publisherScratch();
  const scriptBase = script.remote.commit(POLICY, "gates: { command: test }\n");
  script.remote.git("push", "--quiet", "origin", "main");
  const executable = patchFile(
    script,
    "src/hooks/guard.ts",
    "#!/usr/bin/env bun\n",
    scriptBase,
  ).replace("new file mode 100644", "new file mode 100755");
  expect(executable).toContain("100755");
  await waitsForApproval(
    script,
    script.request(script.propose(executable), { baseSha: scriptBase }),
  );

  // Moving a protected hook into src/hooks/ still changes the protected old path.
  await using movedHook = publisherScratch();
  movedHook.remote.commit(POLICY, "gates: { command: test }\n");
  const movedBase = movedHook.remote.commit("hooks/pre-commit", "#!/bin/sh\n");
  movedHook.remote.git("push", "--quiet", "origin", "main");
  const movedTop = movedHook.remote.git("rev-parse", "--show-toplevel").trim();
  mkdirSync(join(movedTop, "src", "hooks"), { recursive: true });
  movedHook.remote.git("mv", "hooks/pre-commit", "src/hooks/useAuth.ts");
  const movedPatch = movedHook.remote.git("diff", "--cached", "--binary", "-M");
  movedHook.remote.git("reset", "--quiet", "--hard", movedBase);
  await waitsForApproval(
    movedHook,
    movedHook.request(movedHook.propose(movedPatch), { baseSha: movedBase }),
  );
});

test.each([
  ["deleted", ["rm"]],
  ["moved out", ["mv"]],
  ["made executable", ["update-index", "--chmod=+x"]],
])("a protected file that is %s waits for approval", async (_, change) => {
  await using host = publisherScratch();
  host.remote.commit(POLICY, "gates: { command: test }\n");
  const from = ".github/workflows/run.yml";
  const baseSha = host.remote.commit(from, "on: push\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.remote.git(...change, from, ...(change[0] === "mv" ? ["run.yml"] : []));
  const patch = host.remote.git("diff", "--cached", "--binary", "-M");
  host.remote.git("reset", "--quiet", "--hard", baseSha);
  await waitsForApproval(host, host.request(host.propose(patch), { baseSha }));
});

test("a submodule entry waits for approval even when publish.protected_paths is absent", async () => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, "gates: { command: test }\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.remote.git(
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${baseSha},vendor/sub`,
  );
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", baseSha);
  await waitsForApproval(host, host.request(host.propose(patch), { baseSha }));
});

test.each([
  [".github", ""],
  ["secure", '"secure/workflows/**"'],
  ["tools", ""],
])("a link at %s waits for approval", async (link, paths) => {
  await using host = publisherScratch();
  const baseSha = host.remote.commit(POLICY, protecting(paths));
  host.remote.git("push", "--quiet", "origin", "main");
  // A link to a directory of workflows: no changed path is inside a
  // protected directory, yet the link may bring its files there.
  const top = host.remote.git("rev-parse", "--show-toplevel").trim();
  mkdirSync(join(top, "ci", "workflows"), { recursive: true });
  writeFileSync(join(top, "ci", "workflows", "run.yml"), "on: push\n");
  symlinkSync("ci", join(top, link));
  host.remote.git("add", "--all");
  const patch = host.remote.git("diff", "--cached", "--binary");
  host.remote.git("reset", "--quiet", "--hard", baseSha);
  host.remote.git("clean", "-dfq");
  await waitsForApproval(host, host.request(host.propose(patch), { baseSha }));
});

test("the dashboard is not asked either when no protected file changed", async () => {
  await using host = publisherScratch();
  await publishesAtOnce(host, withPolicy(host, protecting("")), {
    dashboardApproval: true,
  });
});

test("a change to a protected file waits until the owner approves it", async () => {
  await using host = publisherScratch();
  const request = withPolicy(host, protecting("README.md"));
  let shown: { id: string } | undefined;
  host.onWait((count) => {
    expect(host.forge.pulls).toEqual([]);
    if (count === 2) {
      const listed = host.cli("proposals");
      expectSpawnExit(listed, 0);
      shown = JSON.parse(listed.stdout);
      expectSpawnExit(host.cli("approve", shown?.id ?? ""), 0);
    }
  });
  expect(await host.start().publish(request)).toEqual({
    state: "published",
    pullRequest: 41,
  });
  expect(host.reports[0]).toMatchObject({ approvalId: shown?.id });
});

test("the dashboard is shown the protected files and no diff", async () => {
  await using host = publisherScratch();
  await waitsForApproval(host, withPolicy(host, protecting("'*.md'")), {
    dashboardApproval: true,
  });
  const [proposed] = host.reports;
  const preview =
    proposed?.resultKind === "proposal"
      ? proposed.publicationPreview
      : undefined;
  expect(preview).toMatchObject({
    files: ["README.md"],
    protectedFiles: ["README.md"],
  });
  expect(preview).not.toHaveProperty("diff");
});

test("protection is read from the claim's base branch, not the default one", async () => {
  await using guarded = publisherScratch();
  await waitsForApproval(
    guarded,
    managedBase(guarded, protecting(""), protecting("README.md")),
  );
  await using open = publisherScratch();
  await publishesAtOnce(
    open,
    managedBase(open, protecting("README.md"), protecting("")),
  );
  expect(open.forge.pulls).toMatchObject([{ base: "managed" }]);
});

test.each([
  ["an unreadable policy", "pull_requests: [\n"],
  [
    "a policy of the wrong shape",
    "pull_requests: { publish: { protected_paths: README.md } }\n",
  ],
  ["a null publish section", "pull_requests: { publish: null }\n"],
  [
    "an unknown key under publish",
    "pull_requests: { publish: { protected_path: [README.md] } }\n",
  ],
  [
    "an unknown key under pull_requests",
    "pull_requests: { pubish: { protected_paths: [README.md] } }\n",
  ],
  [
    "a malformed glob in publish.protected_paths",
    'pull_requests: { publish: { protected_paths: ["{a,b"] } }\n',
  ],
])("%s protects every file", async (_name, policy) => {
  await using host = publisherScratch();
  await waitsForApproval(host, withPolicy(host, policy));
});

test("a symlink at .config/jig.yaml protects every file even if its target parses as YAML", async () => {
  await using host = publisherScratch();
  const top = host.remote.git("rev-parse", "--show-toplevel").trim();
  mkdirSync(join(top, ".config"), { recursive: true });
  symlinkSync("a: b", join(top, POLICY));
  host.remote.git("add", POLICY);
  host.remote.git("commit", "--quiet", "-m", "symlink policy");
  const baseSha = host.remote.git("rev-parse", "HEAD").trim();
  host.remote.git("push", "--quiet", "origin", "main");
  await waitsForApproval(
    host,
    host.request(host.propose(host.patch()), { baseSha }),
  );
});

test("a base branch without a policy protects every file", async () => {
  await using host = publisherScratch();
  await waitsForApproval(host, host.request(host.propose(host.patch())));
});

test("a file the base branch protects right before the push is not pushed unasked", async () => {
  await using host = publisherScratch();
  const request = withPolicy(host, protecting(""));
  host.effects.beforeHandOver = () => {
    host.effects.beforeHandOver = undefined;
    host.remote.commit(POLICY, protecting("README.md"));
    host.remote.git("push", "--quiet", "origin", "main");
  };
  expect(await host.start().publish(request)).toMatchObject({
    state: "person",
  });
  expect(host.remote.branches()).not.toContain(BRANCH);
  expect(host.forge.pulls).toEqual([]);
});

test("a base branch that cannot be read right before the push is asked again", async () => {
  await using host = publisherScratch();
  const request = withPolicy(host, protecting(""));
  const { bare } = host.remote;
  host.effects.beforeHandOver = () => {
    host.effects.beforeHandOver = undefined;
    renameSync(bare, `${bare}.away`);
  };
  let waited = 0;
  host.onWait(() => {
    waited += 1;
    renameSync(`${bare}.away`, bare);
  });
  expect(await host.start().publish(request)).toEqual({
    state: "published",
    pullRequest: 41,
  });
  expect(waited).toBe(1);
  expect(host.forge.pulls).toHaveLength(1);
});

test("a restart after the push of an unasked pickup opens its draft", async () => {
  await using host = publisherScratch();
  const request = withPolicy(host, protecting(""));
  host.effects.killAfter = "git.push";
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  const target = host.effects.effects[0];
  assert(target?.effectKind === "git.push");
  const { workId, attempt, leaseId, evidenceRevision } = request.claim;
  const effect = { ...target, workId, attempt };
  const pushed = {
    tryId: 1,
    slot: "git.push",
    incarnation: "previous",
    request: {
      ...effect,
      leaseId,
      expectedEvidenceRevision: evidenceRevision,
      grantRevision: 1,
      effectDigest: effectDigest(effect),
      idempotencyKey: "push",
    },
    reservationId: "reservation",
    invocationId: "invocation",
    step: "applied",
    proof: null,
    started: null,
    code: null,
    place: null,
    reported: true,
  } as const;
  expect(
    await host.start().resume(
      request,
      () => [pushed],
      async () => undefined,
    ),
  ).toEqual({ state: "published", pullRequest: 41 });
  expect(host.forge.pulls).toMatchObject([{ draft: true, head: BRANCH }]);
});

test("only a result that the Hub has heard of can wait for the next process", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  const unheard = host.start({
    report: () => {
      throw new Killed();
    },
  });
  await expect(unheard.publish(request)).rejects.toThrow(Killed);
  expect(host.start().canResume(request, [])).toBe(false);

  // Nor can one that needs nobody's approval.
  await using open = publisherScratch();
  const free = withPolicy(open, protecting(""));
  const silent = open.start({
    report: () => {
      throw new Killed();
    },
  });
  await expect(silent.publish(free)).rejects.toThrow(Killed);
  expect(open.start().canResume(free, [])).toBe(false);

  // The Hub hears of it, and this process ends while the owner is asked.
  host.onWait(() => {
    throw new Killed();
  });
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  const { id } = JSON.parse(host.cli("proposals").stdout);
  expect(host.start().canResume(request, [])).toBe(true);
  host.onWait(() => expectSpawnExit(host.cli("approve", id), 0));
  expect(
    await host.start().resume(
      request,
      () => [],
      async () => undefined,
    ),
  ).toEqual({ state: "published", pullRequest: 41 });
  expect(host.effects.effects.map(({ effectKind }) => effectKind)).toEqual([
    "git.push",
    "forge.write",
  ]);
});

test("a push that was never handed over leaves its result to the next process", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => {
    throw new Killed();
  });
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  const tried = (step: Step) =>
    [
      { step, request: { effectKind: "git.push", target: {} } },
    ] as unknown as EffectTry[];
  const next = host.start();
  for (const step of [
    "reserving",
    "reserved",
    "consuming",
    "not-started",
  ] as const)
    expect(next.canResume(request, tried(step))).toBe(true);
  for (const step of ["handed-over", "uncertain", "applied"] as const)
    expect(next.canResume(request, tried(step))).toBe(false);
});

test("a result whose record is cut short ends alone and not its host", async () => {
  await using host = publisherScratch();
  const request = host.request(host.propose(host.patch()));
  host.onWait(() => {
    throw new Killed();
  });
  await expect(host.start().publish(request)).rejects.toThrow(Killed);
  const [record] = new Bun.Glob(
    "publisher/publications/*/prepared.json",
  ).scanSync(host.state);
  assert(record);
  const path = join(host.state, record);
  writeFileSync(path, readFileSync(path, "utf8").slice(0, 80));
  const next = host.start();
  expect(next.canResume(request, [])).toBe(false);
  expect(() => next.over(request.claim)).not.toThrow();
});
