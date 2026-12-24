import { afterEach, expect, test, setDefaultTimeout } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { byPlatform } from "../../../../lib/test-helpers/windows-skip.ts";

import { shellQuote } from "../../../../plugin/shared/cli.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  cleanupFixtures,
  expireSession,
  interruptSetup,
  setupInRemovedCheckout,
  cli,
  fixture,
  git,
  launch,
  roots,
  run,
  sessions,
  setup,
  touch,
} from "./review-fixture.ts";

setDefaultTimeout(30000);
afterEach(cleanupFixtures);

test("one NUL list includes committed, staged, unstaged, untracked and deleted paths", () => {
  const root = fixture();
  writeFileSync(join(root, "committed.ts"), "committed\n");
  git(root, "add", "committed.ts");
  git(root, "commit", "-m", "change");
  writeFileSync(join(root, "staged.ts"), "staged\n");
  git(root, "add", "staged.ts");
  writeFileSync(join(root, "kept.ts"), "reviewed\n");
  rmSync(join(root, "deleted.ts"));
  writeFileSync(join(root, "café & [draft].ts"), "untracked\n");
  const state = setup(root);
  expect(
    readFileSync(state.files, "utf8").split("\0").filter(Boolean).sort(),
  ).toEqual(
    [
      "café & [draft].ts",
      "committed.ts",
      "deleted.ts",
      "kept.ts",
      "staged.ts",
    ].sort(),
  );
});

test("explicit files preserve punctuation, deduplicate, and reject newline or escaping paths", () => {
  const root = fixture();
  touch(root, "café & [draft].ts");
  const state = setup(root, "café & [draft].ts", "kept.ts", "kept.ts");
  expect(readFileSync(state.files, "utf8").split("\0").filter(Boolean)).toEqual(
    ["café & [draft].ts", "kept.ts"],
  );
  for (const path of ["bad\nname", "../escape", "/absolute"]) {
    const result = run(root, process.execPath, [
      ...launch,
      "setup",
      "--files",
      path,
    ]);
    expectSpawnExit(result, 1);
    expect(result.stderr).toMatch(/path|newline/i);
  }
});

test("policy executes the base script against reviewed contents with isolated runtime and environment", () => {
  const root = fixture();
  writeFileSync(join(root, "kept.ts"), "reviewed\n");
  writeFileSync(
    join(root, "check.ts"),
    'throw new Error("reviewed script ran")',
  );
  writeFileSync(join(root, "bunfig.toml"), 'preload = ["./evil.ts"]\n');
  writeFileSync(
    join(root, "evil.ts"),
    'throw new Error("reviewed preload ran")',
  );
  writeFileSync(join(root, ".env"), "EVIL=dotenv\nSTRICT=1\n");
  const state = setup(root, "kept.ts", "deleted.ts");
  rmSync(join(root, "deleted.ts"));
  const result = run(
    root,
    process.execPath,
    [
      "--no-env-file",
      `--config=${join(state.baseTree, "../empty-bunfig.toml")}`,
      cli,
      "check",
      state.session,
      "check.ts",
      "rules.yaml",
    ],
    {
      ...process.env,
      EVIL: "inherited",
      JIG_TRACE: "1",
      JIG_TRACE_FILE: join(root, "caller-trace.jsonl"),
      TRACEPARENT: "00-11111111111111111111111111111111-2222222222222222-01",
      STRICT: "1",
      JIG_CONSUMER_ROOT: root,
      JIG_OVERLAY: join(root, ".config/jig.yaml"),
    },
  );
  expectSpawnExit(result, 0);
  const output = JSON.parse(result.stdout);
  expect(output.args).toEqual(["kept.ts"]);
  expect(output.text).toBe("reviewed\n");
  expect(output.overlay).toBe(join(state.baseTree, ".config/jig.yaml"));
  expect(output.rules).toBe(join(state.baseTree, "rules.yaml"));
  expect(output.evil).toBeUndefined();
  expect(output.strict).toBeUndefined();
  expect(output.trace).toBeUndefined();
  expect(output.traceFile).toBeUndefined();
  expect(output.traceparent).toBeUndefined();
});

test("configured catalog command reads the fixed file list from stdin inside the base snapshot", () => {
  const root = fixture(true);
  writeFileSync(join(root, "plan.ts"), 'throw new Error("reviewed plan ran")');
  touch(root, "café & [draft].ts");
  const state = setup(root, "café & [draft].ts", "kept.ts");
  const result = run(root, process.execPath, [
    ...launch,
    "catalog",
    state.session,
  ]);
  expectSpawnExit(result, 0);
  expect(JSON.parse(result.stdout)).toEqual({
    files: ["café & [draft].ts", "kept.ts"],
    reviewSkills: ["design"],
  });
});

test("relative base preloads execute before entering the reviewed data tree", () => {
  const root = fixture(false, true);
  writeFileSync(join(root, "kept.ts"), "reviewed\n");
  writeFileSync(join(root, "preload.ts"), 'throw new Error("HEAD PRELOAD")');
  const state = setup(root, "kept.ts");
  const result = run(root, process.execPath, [
    ...launch,
    "check",
    state.session,
    "check.ts",
    "rules.yaml",
  ]);
  expectSpawnExit(result, 0);
  const output = JSON.parse(result.stdout);
  expect(output.preload).toBe("BASE");
  expect(output.main).toBe(true);
  expect(output.text).toBe("reviewed\n");
  expect(result.stderr).toContain("BASE PRELOAD");
  expect(result.stderr).not.toContain("HEAD PRELOAD");
});

test("setup removes reviewed-tree PATH entries before running even the first git probe", () => {
  const root = fixture();
  const bin = join(root, "bin");
  const marker = join(root, "ran-untrusted-git");
  mkdirSync(bin);
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "ran");process.exitCode=1;\n`,
  );
  const result = run(root, process.execPath, [...launch, "setup"], {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
  });
  expectSpawnExit(result, 0);
  sessions.push(JSON.parse(result.stdout).session);
  expect(existsSync(marker)).toBe(false);
  const refused = run(root, process.execPath, [...launch, "setup"], {
    ...process.env,
    PATH: bin,
  });
  expectSpawnExit(refused, 1);
  expect(existsSync(marker)).toBe(false);
  expect(refused.stderr).toContain("policy PATH has no trusted");
});

test("an unfinished background validator cannot certify a successful catalog plan", () => {
  const root = fixture(true);
  git(root, "checkout", "main");
  const foreground = resolve(
    import.meta.dir,
    "../../../../packages/harness/src/skills/drive-pr/foreground-wait.ts",
  );
  const validator = byPlatform(
    "Windows reaps registered foreground runners; POSIX reaps the policy process group",
    {
      windows: `import {readdirSync,readFileSync} from "node:fs";import {join} from "node:path";const launched=Bun.spawnSync([process.execPath,${JSON.stringify(foreground)},"launch","--",process.execPath,"-e","setInterval(()=>{},1000)"],{stdout:"pipe",stderr:"pipe",env:Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith("CODEX_")))});if(launched.exitCode!==0)throw new Error(launched.stderr.toString());const dir=join(process.cwd(),".context","foreground-wait");const generation=readdirSync(dir).find(name=>name.startsWith("gen-"));await Bun.write("unfinished.pid",readFileSync(join(dir,generation,"runner.pid")));`,
      posix:
        'const child=Bun.spawn([process.execPath,"-e","setInterval(()=>{},1000)"],{stdin:"ignore",stdout:"ignore",stderr:"ignore"});await Bun.write("unfinished.pid",String(child.pid));child.unref();',
    },
  );
  writeFileSync(
    join(root, "plan.ts"),
    `${validator}console.log(JSON.stringify({reviewSkills:[]}));`,
  );
  git(root, "add", "plan.ts");
  git(root, "commit", "-m", "background validator");
  git(root, "checkout", "change");
  const state = setup(root, "kept.ts");
  const pidFile = join(state.baseTree, "unfinished.pid");
  try {
    const result = run(root, process.execPath, [
      ...launch,
      "catalog",
      state.session,
    ]);
    expectSpawnExit(result, 1);
    expect(result.stderr).toContain("unfinished descendants");
  } finally {
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        // The review runner normally reaps the validator before returning.
      }
    }
  }
});

test("GitHub default-branch fallback also excludes reviewed-tree executables", () => {
  const root = fixture();
  git(root, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  const reviewedBin = join(root, "bin");
  const trustedBin = mkdtempSync(join(tmpdir(), "review-trusted-tools-"));
  roots.push(trustedBin);
  mkdirSync(reviewedBin);
  const marker = join(root, "ran-untrusted-gh");
  writeFakeProgram(
    join(reviewedBin, "gh"),
    `#!/usr/bin/env bun\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "ran");console.log("main");\n`,
  );
  writeFakeProgram(
    join(trustedBin, "gh"),
    '#!/usr/bin/env bun\nconsole.log("main");\n',
  );
  const result = run(
    root,
    process.execPath,
    [...launch, "setup", "--files", "kept.ts"],
    {
      ...process.env,
      PATH: [reviewedBin, trustedBin, process.env.PATH ?? ""].join(delimiter),
    },
  );
  expectSpawnExit(result, 0);
  sessions.push(JSON.parse(result.stdout).session);
  expect(existsSync(marker)).toBe(false);
});

test("gh lookups name the selected remote's repository, and fall back to gh's own when the remote is no owner/repo address", () => {
  const trustedBin = mkdtempSync(join(tmpdir(), "review-trusted-tools-"));
  roots.push(trustedBin);
  const seen = join(trustedBin, "gh-args.txt");
  writeFakeProgram(
    join(trustedBin, "gh"),
    `#!/usr/bin/env bun\nimport {appendFileSync} from "node:fs";appendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)) + "\\n");console.log("main");\n`,
  );
  const env = {
    ...process.env,
    PATH: [trustedBin, process.env.PATH ?? ""].join(delimiter),
  };
  const lookups = (address: string | null): string[] => {
    rmSync(seen, { force: true });
    const root = fixture();
    git(root, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    if (address) {
      git(root, "config", `url.${root}.insteadOf`, address);
      git(root, "remote", "set-url", "origin", address);
    }
    const result = run(
      root,
      process.execPath,
      [...launch, "setup", "--pr", "7", "--files", "kept.ts"],
      env,
    );
    expectSpawnExit(result, 0);
    sessions.push(JSON.parse(result.stdout).session);
    return readFileSync(seen, "utf8").trim().split("\n");
  };
  expect(lookups("https://github.com/acme/widgets.git")).toEqual([
    JSON.stringify([
      "repo",
      "view",
      "acme/widgets",
      "--json",
      "defaultBranchRef",
      "-q",
      ".defaultBranchRef.name",
    ]),
    JSON.stringify([
      "pr",
      "view",
      "7",
      "-R",
      "acme/widgets",
      "--json",
      "baseRefName",
      "-q",
      ".baseRefName",
    ]),
  ]);
  const local = lookups(null).join("\n");
  expect(local).not.toContain("acme");
  expect(local).not.toContain("-R");
});

test("git and gh keep their transport settings, and nothing else of the caller's environment", () => {
  const root = fixture();
  git(root, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
  const trustedBin = mkdtempSync(join(tmpdir(), "review-trusted-tools-"));
  roots.push(trustedBin);
  const seen = join(trustedBin, "gh-env.json");
  writeFakeProgram(
    join(trustedBin, "gh"),
    `#!/usr/bin/env bun\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));console.log("main");\n`,
  );
  const result = run(
    root,
    process.execPath,
    [...launch, "setup", "--files", "kept.ts"],
    {
      ...process.env,
      PATH: [trustedBin, process.env.PATH ?? ""].join(delimiter),
      SSH_AUTH_SOCK: "/agent.sock",
      HTTPS_PROXY: "http://proxy.invalid:3128",
      APPDATA: "C:\\Users\\someone\\AppData\\Roaming",
      GH_CONFIG_DIR: "/gh-config",
      REVIEW_TEST_UNLISTED: "kept out",
    },
  );
  expectSpawnExit(result, 0);
  sessions.push(JSON.parse(result.stdout).session);
  const env = JSON.parse(readFileSync(seen, "utf8"));
  expect(env.SSH_AUTH_SOCK).toBe("/agent.sock");
  expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:3128");
  expect(env.APPDATA).toBe("C:\\Users\\someone\\AppData\\Roaming");
  expect(env.GH_CONFIG_DIR).toBe("/gh-config");
  expect(env.REVIEW_TEST_UNLISTED).toBeUndefined();
});

test("catalog membership matches literal whole records instead of prefixes or globs", () => {
  const root = fixture(true);
  const catalog = "catalog[1].yaml";
  git(root, "checkout", "main");
  writeFileSync(join(root, catalog), "areas: {}\n");
  const overlay = join(root, ".config/jig.yaml");
  writeFileSync(
    overlay,
    `${readFileSync(overlay, "utf8")}  change_areas_catalog: ${JSON.stringify(catalog)}\n`,
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "catalog policy");
  git(root, "checkout", "change");
  const lookalikes = [`prefix/${catalog}`, "catalog1.yaml", `${catalog}.bak`];
  touch(root, ...lookalikes);
  const absent = setup(root, ...lookalikes);
  const absentResult = run(root, process.execPath, [
    ...launch,
    "catalog",
    absent.session,
  ]);
  expectSpawnExit(absentResult, 0);
  expect(absentResult.stderr).not.toContain("catalog_changed");
  expect(JSON.parse(absentResult.stdout).files).toEqual([...lookalikes].sort());
  touch(root, catalog);
  const present = setup(root, ...lookalikes, catalog);
  const presentResult = run(root, process.execPath, [
    ...launch,
    "catalog",
    present.session,
  ]);
  expectSpawnExit(presentResult, 0);
  expect(presentResult.stderr).toBe("catalog_changed\n");
});

test("setup keeps an earlier review between commands", () => {
  const root = fixture();
  const first = setup(root, "kept.ts");
  setup(root, "kept.ts");
  const files = run(root, process.execPath, [
    ...launch,
    "files",
    first.session,
  ]);
  expectSpawnExit(files, 0);
  expect(JSON.parse(files.stdout)).toEqual(["kept.ts"]);
  expect(git(root, "worktree", "list")).toContain(first.baseTree);
});

test("review commands renew a session's lease", () => {
  const root = fixture();
  const state = setup(root, "kept.ts");
  const earlier = (currentMs() - 60_000) / 1000;
  utimesSync(state.session, earlier, earlier);
  const previous = statSync(state.session).mtimeMs;
  const files = run(root, process.execPath, [
    ...launch,
    "files",
    state.session,
  ]);
  expectSpawnExit(files, 0);
  expect(statSync(state.session).mtimeMs).toBeGreaterThan(previous);
});

test("cleanup refuses while concurrent review commands use the base snapshot", async () => {
  const root = fixture();
  writeFileSync(
    join(root, "pause.ts"),
    `import { existsSync } from "node:fs";
import { join } from "node:path";
const [ready, resume] = process.argv.slice(2);
await Bun.write(ready, "");
const deadline = Date.now() + 15000;
while (!existsSync(resume)) {
  if (Date.now() >= deadline) throw new Error("review operation was not resumed");
  await Bun.sleep(10);
}
console.log(await Bun.file(join(import.meta.dir, "kept.ts")).text());`,
  );
  git(root, "add", "pause.ts");
  git(root, "commit", "-m", "add pausing policy");
  git(root, "branch", "-f", "main", "HEAD");
  const state = setup(root, "kept.ts");

  function startOperation(name: string) {
    const ready = join(root, `${name}-ready`);
    const resume = join(root, `${name}-resume`);
    const child = Bun.spawn(
      [
        process.execPath,
        ...launch,
        "run",
        state.session,
        "reviewed",
        "pause.ts",
        ready,
        resume,
      ],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    const result = Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
    return { ready, resume, result };
  }

  const operations = [startOperation("first"), startOperation("second")];
  const cleanup = () =>
    run(root, process.execPath, [...launch, "cleanup", state.session]);
  function expectBusy() {
    const refused = cleanup();
    expectSpawnExit(refused, 1);
    expect(refused.stderr).toContain("the review session is busy");
    expect(existsSync(state.session)).toBe(true);
    expect(git(root, "worktree", "list")).toContain(state.baseTree);
  }
  try {
    const deadline = Date.now() + 5000;
    while (operations.some(({ ready }) => !existsSync(ready))) {
      if (Date.now() >= deadline)
        throw new Error("both review operations did not start");
      await Bun.sleep(10);
    }

    for (const operation of operations) {
      expectBusy();
      writeFileSync(operation.resume, "");
      const completed = await operation.result;
      expectSpawnExit(completed, 0);
      expect(completed.stdout.trim()).toBe("base");
    }
    expectSpawnExit(cleanup(), 0);
    expect(existsSync(dirname(state.session))).toBe(false);
    expect(git(root, "worktree", "list")).not.toContain(state.baseTree);
  } finally {
    for (const { resume } of operations) writeFileSync(resume, "");
    await Promise.all(operations.map(({ result }) => result));
  }
});

test.skipIf(process.platform === "win32")(
  "setup removes an expired session abandoned without cleanup",
  () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    const directory = dirname(first.session);
    expireSession(first);
    const files = run(root, process.execPath, [
      ...launch,
      "files",
      first.session,
    ]);
    expectSpawnExit(files, 1);
    expect(files.stderr).toContain("the review session expired");
    expect(git(root, "worktree", "list")).toContain(first.baseTree);
    setup(root, "kept.ts");
    expect(existsSync(first.baseTree)).toBe(false);
    expect(existsSync(directory)).toBe(false);
    expect(git(root, "worktree", "list")).not.toContain(first.baseTree);
  },
);

test
  .skipIf(process.platform === "win32")
  .each([
    "removed checkout",
    "no owner file",
    "no session file",
    "locked by an interrupted add",
  ])("setup removes an expired session of the clone (%s)", (left) => {
  const root = fixture();
  const first =
    left === "removed checkout" || left === "no owner file"
      ? setupInRemovedCheckout(root)
      : setup(root, "kept.ts");
  if (left === "removed checkout" || left === "no owner file")
    expireSession(first);
  else interruptSetup(first);
  if (left === "no owner file")
    rmSync(join(dirname(first.session), "owner.json"));
  if (left === "locked by an interrupted add")
    git(root, "worktree", "lock", "--reason", "initializing", first.baseTree);
  expect(git(root, "worktree", "list")).toContain(first.baseTree);
  setup(root, "kept.ts");
  expect(existsSync(dirname(first.session))).toBe(false);
  expect(git(root, "worktree", "list")).not.toContain(first.baseTree);
});

test.skipIf(process.platform === "win32")(
  "setup keeps another clone's expired session and one still being set up",
  () => {
    const root = fixture();
    const starting = setup(root, "kept.ts");
    rmSync(starting.session);
    const other = fixture();
    const foreign = setup(other, "kept.ts");
    expireSession(foreign);
    setup(root, "kept.ts");
    expect(git(root, "worktree", "list")).toContain(starting.baseTree);
    expect(existsSync(starting.baseTree)).toBe(true);
    expect(git(other, "worktree", "list")).toContain(foreign.baseTree);
    expect(existsSync(foreign.session)).toBe(true);
  },
);

test.skipIf(process.platform === "win32")(
  "setup publishes the owner before Git registers the base, and holds it open",
  () => {
    const root = fixture();
    const bin = mkdtempSync(join(tmpdir(), "review tools "));
    roots.push(bin);
    const seen = join(bin, "seen");
    writeFakeProgram(
      join(bin, "git"),
      `#!/bin/sh
if [ "$1" = worktree ] && [ "$2" = add ]; then
  owner="$(dirname "$4")/owner.json"
  cat "$owner" > "${seen}"
  lsof -t "$owner" > "${seen}-holders"
fi
exec "${requireUnshimmedGit()}" "$@"
`,
    );
    const result = run(
      root,
      process.execPath,
      [...launch, "setup", "--files", "kept.ts"],
      {
        ...process.env,
        PATH: [bin, process.env.PATH ?? ""].join(delimiter),
      },
    );
    expectSpawnExit(result, 0);
    const state = JSON.parse(result.stdout);
    sessions.push(state.session);
    expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual({
      clone: realpathSync(join(root, ".git")),
      baseTree: state.baseTree,
    });
    expect(readFileSync(`${seen}-holders`, "utf8").trim()).not.toBe("");
  },
);

test.skipIf(process.platform === "win32")(
  "the sweep's holder check never runs a program of the reviewed tree",
  () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    expireSession(first);
    const planted = join(root, "bin");
    mkdirSync(planted);
    const marker = join(root, "planted-ran");
    writeFakeProgram(
      join(planted, "lsof"),
      `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit 1\n`,
    );
    const trusted = mkdtempSync(join(dirname(root), "review tools "));
    roots.push(trusted);
    const checked = join(trusted, "holder-check");
    writeFakeProgram(
      join(trusted, "lsof"),
      `#!/bin/sh
if [ "$1" = -a ]; then
  # The working-directory probe falls back to lsof when /proc is unavailable.
  printf 'p%s\\nn/\\n' "$$"
  exit 0
fi
printf '%s\\n' "$@" > ${shellQuote(checked)}
exit 1
`,
    );
    writeFakeProgram(
      join(trusted, "find"),
      "#!/bin/sh\nprintf '/proc/%s\\t/\\n' \"$$\"\n",
    );
    const result = run(
      root,
      process.execPath,
      [...launch, "setup", "--files", "kept.ts"],
      {
        ...process.env,
        PATH: [planted, trusted, process.env.PATH ?? ""].join(delimiter),
      },
    );
    expectSpawnExit(result, 0);
    sessions.push(JSON.parse(result.stdout).session);
    expect(existsSync(marker)).toBe(false);
    const checkedArgs = readFileSync(checked, "utf8").trimEnd().split("\n");
    expect(checkedArgs.slice(-2)).toEqual(["+D", dirname(first.session)]);
    expect(existsSync(first.baseTree)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "setup removes the Git registration of an already missing session",
  () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    rmSync(dirname(first.session), { recursive: true });
    expect(git(root, "worktree", "list")).toContain(first.baseTree);
    setup(root, "kept.ts");
    expect(git(root, "worktree", "list")).not.toContain(first.baseTree);
  },
);

test.skipIf(process.platform === "win32")(
  "setup keeps an expired session with an open file held from outside it",
  async () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    expireSession(first);
    const marker = join(root, "live-process-started");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const fs = require("node:fs"); fs.openSync(${JSON.stringify(first.files)}, "r"); fs.writeFileSync(${JSON.stringify(marker)}, ""); setInterval(() => {}, 1000);`,
      ],
      { cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    );
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker)) {
        if (Date.now() >= deadline) throw new Error("the holder did not start");
        await Bun.sleep(10);
      }
      setup(root, "kept.ts");
      expect(existsSync(first.files)).toBe(true);
      expect(git(root, "worktree", "list")).toContain(first.baseTree);
    } finally {
      child.kill();
      await child.exited;
    }
  },
);

test.skipIf(process.platform === "win32")(
  "setup and cleanup surface a registered worktree removal failure and retain the session",
  () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    expireSession(first);
    const bin = mkdtempSync(join(dirname(root), "review tools "));
    roots.push(bin);
    writeFakeProgram(
      join(bin, "git"),
      `#!/bin/sh
if [ "$1" = worktree ] && { [ "$2" = remove ] || [ "$2" = prune ]; }; then
  echo "cannot update worktree registration" >&2
  exit 1
fi
exec "${requireUnshimmedGit()}" "$@"
`,
    );
    const env = {
      ...process.env,
      PATH: [bin, process.env.PATH ?? ""].join(delimiter),
    };
    for (const args of [["setup"], ["cleanup", first.session]]) {
      const result = run(root, process.execPath, [...launch, ...args], env);
      expectSpawnExit(result, 1);
      expect(result.stderr).toContain("cannot update worktree registration");
      expect(existsSync(first.session)).toBe(true);
      expect(existsSync(first.baseTree)).toBe(true);
      expect(git(root, "worktree", "list")).toContain(first.baseTree);
    }
    const retried = run(root, process.execPath, [
      ...launch,
      "cleanup",
      first.session,
    ]);
    expectSpawnExit(retried, 0);
    expect(git(root, "worktree", "list")).not.toContain(first.baseTree);
  },
);

test.skipIf(process.platform === "win32")(
  "setup keeps a review base a person locked, and collects it once unlocked",
  () => {
    for (const reason of [
      "hold for inspection",
      "initializing soon",
      "initializing",
    ])
      withPersonLockedBase(reason);
  },
);

/** A locked, expired session survives the next setup; unlocking it lets a later one collect it. */
function withPersonLockedBase(reason: string): void {
  const root = fixture();
  const first = setup(root, "kept.ts");
  expireSession(first);
  // This case exercises the Git lock. Cases without `idleHolders` exercise real file holders.
  const idle = idleHolders(root);
  const setupWithIdleBase = () => setupWith(root, idle);
  git(root, "worktree", "lock", "--reason", reason, first.baseTree);
  setupWithIdleBase();
  expect(existsSync(first.baseTree)).toBe(true);
  expect(existsSync(first.session)).toBe(true);
  expect(git(root, "worktree", "list")).toContain(first.baseTree);

  git(root, "worktree", "unlock", first.baseTree);
  setupWithIdleBase();
  expect(existsSync(first.baseTree)).toBe(false);
  expect(existsSync(dirname(first.session))).toBe(false);
}

test.skipIf(process.platform === "win32")(
  "cleanup reports a person-locked review base instead of removing it",
  () => {
    const root = fixture();
    const state = setup(root, "kept.ts");
    git(
      root,
      "worktree",
      "lock",
      "--reason",
      "hold for inspection",
      state.baseTree,
    );
    const refused = run(root, process.execPath, [
      ...launch,
      "cleanup",
      state.session,
    ]);
    expectSpawnExit(refused, 1);
    expect(refused.stderr).toContain("locked: hold for inspection");
    expect(existsSync(state.baseTree)).toBe(true);
    expect(existsSync(state.session)).toBe(true);

    git(root, "worktree", "unlock", state.baseTree);
    const cleaned = run(root, process.execPath, [
      ...launch,
      "cleanup",
      state.session,
    ]);
    expectSpawnExit(cleaned, 0);
    expect(existsSync(state.baseTree)).toBe(false);
  },
);

test.skipIf(process.platform === "win32")(
  "setup keeps an expired session while a command holds its fence",
  async () => {
    const root = fixture();
    const first = setup(root, "kept.ts");
    expireSession(first);
    const directory = dirname(first.session);
    // No process holds the session's files, whatever else runs on the
    // machine, so the fence is the only reason left to keep the session.
    const idle = idleHolders(root);
    const holder = holdFence(root, directory);
    try {
      await holder.ready;
      setupWith(root, idle, "kept.ts");
      expect(existsSync(first.baseTree)).toBe(true);
      expect(existsSync(first.session)).toBe(true);
      expect(git(root, "worktree", "list")).toContain(first.baseTree);
    } finally {
      await holder.stop();
    }

    // The holder released the fence before it exited, so this setup takes
    // the fence at once instead of reclaiming a dead holder's lock in time.
    setupWith(root, idle, "kept.ts");
    expect(existsSync(first.baseTree)).toBe(false);
    expect(existsSync(directory)).toBe(false);
  },
);

/**
 * An environment whose `lsof` and `find` see no process in a review session
 * directory, so a collection's proof turns on the lease, a lock and the fence
 * alone.
 */
function idleHolders(root: string): Record<string, string | undefined> {
  const bin = mkdtempSync(join(dirname(root), "review tools "));
  roots.push(bin);
  writeFakeProgram(
    join(bin, "lsof"),
    `#!/bin/sh
if [ "$1" = -a ]; then
  printf 'p%s\\nn/\\n' "$$"
  exit 0
fi
exit 1
`,
  );
  writeFakeProgram(
    join(bin, "find"),
    "#!/bin/sh\nprintf '/proc/%s\\t/\\n' \"$$\"\n",
  );
  return {
    ...process.env,
    PATH: [bin, process.env.PATH ?? ""].join(delimiter),
  };
}

/** Run a setup in `env` that must succeed, and record its session for cleanup. */
function setupWith(
  root: string,
  env: Record<string, string | undefined>,
  ...files: string[]
) {
  const result = run(
    root,
    process.execPath,
    [...launch, "setup", ...(files.length ? ["--files", ...files] : [])],
    env,
  );
  expectSpawnExit(result, 0);
  sessions.push(JSON.parse(result.stdout).session);
}

test.skipIf(process.platform === "win32")(
  "a review command neither reads nor renews a session a collection holds",
  async () => {
    const root = fixture();
    const state = setup(root, "kept.ts");
    const earlier = (currentMs() - 60_000) / 1000;
    utimesSync(state.session, earlier, earlier);
    const previous = statSync(state.session).mtimeMs;
    const holder = holdFence(root, dirname(state.session));
    try {
      await holder.ready;
      const files = run(root, process.execPath, [
        ...launch,
        "files",
        state.session,
      ]);
      expectSpawnExit(files, 1);
      expect(files.stderr).toContain("holds the review session");
      expect(statSync(state.session).mtimeMs).toBe(previous);
    } finally {
      await holder.stop();
    }

    const files = run(root, process.execPath, [
      ...launch,
      "files",
      state.session,
    ]);
    expectSpawnExit(files, 0);
    expect(statSync(state.session).mtimeMs).toBeGreaterThan(previous);
  },
);

/**
 * A child that holds the session's collection fence until `stop`, which asks
 * it to leave the fence and waits until it has exited after releasing it.
 */
function holdFence(
  root: string,
  directory: string,
): { ready: Promise<void>; stop: () => Promise<void> } {
  const marker = join(root, `fence-held-${process.pid}-${directory.length}`);
  const leave = `${marker}.leave`;
  const module = resolve(
    import.meta.dir,
    "../../../../packages/harness/src/shared/review-session.ts",
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
import { existsSync, writeFileSync } from "node:fs";
import { withReviewSessionFence } from ${JSON.stringify(module)};
const held = await withReviewSessionFence(${JSON.stringify(directory)}, async () => {
  writeFileSync(${JSON.stringify(marker)}, "");
  const deadline = Date.now() + 60000;
  while (!existsSync(${JSON.stringify(leave)})) {
    if (Date.now() >= deadline) process.exit(4);
    // fixed-delay: the pause between polls for the request to leave
    await Bun.sleep(10);
  }
});
process.exit(held === null ? 3 : 0);
`,
    ],
    // Both commands must find the fence beside the session even when they
    // use different temporary directories for their own files.
    {
      cwd: root,
      env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  return {
    ready: (async () => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(marker)) {
        if (Date.now() >= deadline)
          throw new Error("the fence holder did not start");
        await Bun.sleep(10);
      }
    })(),
    stop: async () => {
      writeFileSync(leave, "");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const left = await Promise.race([
        child.exited,
        new Promise<null>((done) => {
          // fixed-delay: the deadline for the holder to exit
          timer = setTimeout(() => done(null), 20_000);
        }),
      ]).finally(() => clearTimeout(timer));
      if (left === null) {
        child.kill("SIGKILL");
        await child.exited;
        throw new Error("the fence holder did not leave the fence");
      }
      if (left !== 0)
        throw new Error(`the fence holder exited with status ${left}`);
    },
  };
}

test("policy checks do not run when all selected files have been deleted", () => {
  const root = fixture();
  const state = setup(root, "deleted.ts");
  rmSync(join(root, "deleted.ts"));
  const result = run(root, process.execPath, [
    ...launch,
    "check",
    state.session,
    "check.ts",
    "rules.yaml",
  ]);
  expectSpawnExit(result, 0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toBe("");
});

test("setup refuses a file reached through a link that leaves the repository", () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "review outside "));
  roots.push(outside);
  writeFileSync(join(outside, "outside.ts"), "private\n");
  // "junction" lets Windows make a directory link without privileges.
  symlinkSync(outside, join(root, "linkdir"), "junction");
  const result = run(root, process.execPath, [
    ...launch,
    "setup",
    "--files",
    "linkdir/outside.ts",
  ]);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain("leaves the reviewed tree through a link");
  expect(result.stdout).not.toContain("private");
});

test("setup refuses a path with a parent segment behind a link", () => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), "review outside "));
  roots.push(outside);
  mkdirSync(join(outside, "child"));
  writeFileSync(join(outside, "secret.txt"), "private\n");
  writeFileSync(join(root, "secret.txt"), "inside\n");
  symlinkSync(join(outside, "child"), join(root, "linkdir"), "junction");
  const result = run(root, process.execPath, [
    ...launch,
    "setup",
    "--files",
    "linkdir/../secret.txt",
  ]);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain('must not contain ".." segments');
  expect(result.stdout).not.toContain("private");
});
