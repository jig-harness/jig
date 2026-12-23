/**
 * The host's individual priorities file: the fail-closed host-file reader
 * under it, the record it must hold, and the records a repository's ranking
 * uses with it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { privateTempDir } from "../../../lib/test-helpers/private-dir.ts";
import { readHostLocalFile } from "../../../packages/harness/src/shared/host-local-file.ts";
import {
  effectiveRecords,
  localPrioritiesPath,
  type LocalPrioritiesRead,
  readLocalPriorities,
} from "../../../packages/harness/src/shared/priorities/local.ts";
import { objective, record, SCOPE } from "./priorities-fixtures.ts";

const posix = process.platform !== "win32";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A private directory the reader trusts; on a POSIX system one must exist. */
function home(): string {
  const dir = privateTempDir("jig-local-priorities-");
  if (dir === null)
    throw new Error("no private temporary directory on this system");
  dirs.push(dir);
  return dir;
}

const INDIVIDUAL = `format: priorities/v1
level: individual
scope: me
revision: 3
objectives:
  - id: focus
    class: core
    share: 1
    purpose: what I work on this week
    endState: the epic is done
    owner: me
    epics:
      - scope: ${SCOPE}
        keys: ["#200"]
`;

function write(dir: string, text: string, name = "priorities.local.yaml") {
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !k.startsWith("GIT_")) env[k] = v;
  return env;
}

function git(cwd: string, ...args: string[]) {
  return Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" },
  );
}

function invalidWhy(read: LocalPrioritiesRead): string {
  if (read.state !== "invalid")
    throw new Error(`expected an invalid read: ${JSON.stringify(read)}`);
  return read.why;
}

describe("the individual priorities file's path", () => {
  test("lives in the Jig home directory, beside the weights file", () => {
    expect(localPrioritiesPath({ JIG_HOME: "/x/home" })).toBe(
      join("/x/home", "priorities.local.yaml"),
    );
  });
});

describe.skipIf(!posix)("reading the individual priorities file", () => {
  test("an absent file is no override", () => {
    const path = join(home(), "priorities.local.yaml");
    expect(readLocalPriorities(path)).toEqual({
      path,
      state: "absent",
      why: "absent",
    });
  });

  test("a blank or comment-only file is no override", () => {
    const dir = home();
    expect(readLocalPriorities(write(dir, "")).state).toBe("absent");
    expect(
      readLocalPriorities(write(dir, "# nothing yet\n\n  # later\n")),
    ).toMatchObject({ state: "absent", why: "blank" });
  });

  test("a valid individual record is read", () => {
    const read = readLocalPriorities(write(home(), INDIVIDUAL));
    if (read.state !== "valid") throw new Error(JSON.stringify(read));
    expect(read.record.level).toBe("individual");
    expect(read.record.revision).toBe(3);
    expect(read.record.objectives.map((o) => o.id)).toEqual(["focus"]);
  });

  test("a record at another level is refused", () => {
    const text = INDIVIDUAL.replace("level: individual", "level: repository");
    expect(invalidWhy(readLocalPriorities(write(home(), text)))).toContain(
      "its level is repository, not individual",
    );
  });

  test("YAML that does not parse, an unknown field and shares above one are refused", () => {
    const dir = home();
    expect(
      invalidWhy(readLocalPriorities(write(dir, "level: [individual\n"))),
    ).toContain("is not YAML");
    expect(
      invalidWhy(
        readLocalPriorities(write(dir, `${INDIVIDUAL}extra: true\n`, "b.yaml")),
      ),
    ).toContain("unknown field `extra`");
    const over = INDIVIDUAL.replace("share: 1", "share: 0.7").concat(
      `  - id: second
    class: core
    share: 0.6
    purpose: p
    endState: e
    owner: me
    epics:
      - scope: ${SCOPE}
        keys: ["#300"]
`,
    );
    expect(
      invalidWhy(readLocalPriorities(write(dir, over, "c.yaml"))),
    ).toContain("shares total 1.3, above one");
  });

  test("a reference to an objective of its own that does not exist is refused", () => {
    const text = INDIVIDUAL.replace(
      `    epics:
      - scope: ${SCOPE}
        keys: ["#200"]
`,
      `    refs:
      - level: individual
        scope: me
        id: nowhere
`,
    );
    expect(invalidWhy(readLocalPriorities(write(home(), text)))).toContain(
      "references individual:me:nowhere",
    );
  });

  test("a dangling symbolic link is refused, not read as absent", () => {
    const dir = home();
    const path = join(dir, "priorities.local.yaml");
    symlinkSync(join(dir, "gone.yaml"), path);
    expect(invalidWhy(readLocalPriorities(path))).toContain(
      "symbolic link whose target does not resolve",
    );
  });

  test("a missing file under a Jig home that is a dangling link is refused, not read as absent", () => {
    const dir = home();
    const jigHome = join(dir, ".jig");
    symlinkSync(join(dir, "gone"), jigHome);
    expect(
      invalidWhy(readLocalPriorities(join(jigHome, "priorities.local.yaml"))),
    ).toContain(`${jigHome}, a directory above`);
  });

  test("a file larger than a mebibyte is refused", () => {
    const path = write(home(), `# ${"x".repeat(1024 * 1024)}\n${INDIVIDUAL}`);
    expect(invalidWhy(readLocalPriorities(path))).toContain(
      "is larger than 1048576 bytes",
    );
  });

  test("a file name Git would read as a pattern is checked as itself", () => {
    const dir = home();
    expectSpawnExit(git(dir, "init", "-q"), 0);
    write(dir, INDIVIDUAL, "ab.yaml");
    expectSpawnExit(git(dir, "add", "ab.yaml"), 0);
    // `a[b].yaml` as a pattern matches the tracked ab.yaml; as a name it is untracked.
    expect(readLocalPriorities(write(dir, INDIVIDUAL, "a[b].yaml")).state).toBe(
      "valid",
    );
  });

  test("a symbolic link to a safe file reads its target", () => {
    const dir = home();
    const target = write(dir, INDIVIDUAL, "kept.yaml");
    const path = join(dir, "priorities.local.yaml");
    symlinkSync(target, path);
    const read = readHostLocalFile(path);
    expect(read.ok && read.value?.realPath).toBe(target);
    expect(readLocalPriorities(path).state).toBe("valid");
  });

  test("a directory or another non-regular file is refused", () => {
    const dir = home();
    const path = join(dir, "priorities.local.yaml");
    mkdirSync(path, { mode: 0o700 });
    expect(invalidWhy(readLocalPriorities(path))).toContain(
      "not a regular file",
    );
  });

  test("a file Git tracks is refused", () => {
    const dir = home();
    expectSpawnExit(git(dir, "init", "-q"), 0);
    const path = write(dir, INDIVIDUAL);
    expect(readLocalPriorities(path).state).toBe("valid");
    expectSpawnExit(git(dir, "add", "priorities.local.yaml"), 0);
    expect(invalidWhy(readLocalPriorities(path))).toContain(
      "is tracked by Git",
    );
  });

  test("a file or directory others may write is refused", () => {
    const dir = home();
    const path = write(dir, INDIVIDUAL);
    chmodSync(path, 0o620);
    expect(invalidWhy(readLocalPriorities(path))).toContain(
      "writable by its group or by everyone",
    );
    chmodSync(path, 0o600);
    chmodSync(dir, 0o777);
    const why = invalidWhy(readLocalPriorities(path));
    chmodSync(dir, 0o700);
    expect(why).toContain(`the directory ${dir} is writable`);
  });

  test("a file another user owns is refused", () => {
    const path = write(home(), INDIVIDUAL);
    const other = (process.getuid?.() ?? 0) + 1;
    expect(invalidWhy(readLocalPriorities(path, { uid: other }))).toContain(
      "is owned by another user",
    );
  });

  test("Git that cannot run refuses the file rather than reading it", () => {
    const path = write(home(), INDIVIDUAL);
    expect(
      invalidWhy(readLocalPriorities(path, { git: "/nonexistent/git" })),
    ).toContain("Git could not be run");
  });
});

describe("reading the individual priorities file on Windows", () => {
  test("a present file is refused, since its owner cannot be checked", () => {
    // The file only has to exist; the platform is injected.
    const dir = privateTempDir("jig-local-priorities-");
    if (dir === null) {
      expect(posix).toBe(false);
      return;
    }
    dirs.push(dir);
    const read = readLocalPriorities(write(dir, INDIVIDUAL), {
      platform: "win32",
    });
    expect(invalidWhy(read)).toContain("cannot be checked on Windows");
  });
});

describe.skipIf(!posix)("checking the individual file in a checkout", () => {
  const SCRIPT = resolve(
    import.meta.dir,
    "../../../packages/harness/src/skills/priorities/priorities.ts",
  );

  const REPOSITORY = `format: priorities/v1
level: repository
scope: platform
revision: 1
objectives:
  - id: focus
    class: core
    purpose: p
    endState: e
    owner: maintainers
    epics:
      - scope: acme/widgets
        keys: ["#100"]
`;

  function checkout(
    origin: string | null = "https://github.com/acme/widgets.git",
  ): string {
    const dir = home();
    expectSpawnExit(git(dir, "init", "-q"), 0);
    if (origin !== null)
      expectSpawnExit(git(dir, "remote", "add", "origin", origin), 0);
    mkdirSync(join(dir, ".config"), { recursive: true });
    writeFileSync(join(dir, ".config", "priorities.yaml"), REPOSITORY);
    return dir;
  }

  function validate(cwd: string, scope: string, id = "missing") {
    const text = INDIVIDUAL.replace(
      `    epics:
      - scope: ${SCOPE}
        keys: ["#200"]
`,
      `    refs:
      - level: repository
        scope: ${scope}
        id: ${id}
`,
    );
    return Bun.spawnSync(
      ["bun", SCRIPT, "validate", "--local", "--file", write(home(), text)],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
  }

  test("a reference naming the checkout by its real slug is refused", () => {
    const out = validate(checkout(), "acme/widgets");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("repository:acme/widgets:missing");
  });

  test("a reference to an existing objective naming the checkout by its real slug passes", () => {
    const out = validate(checkout(), "acme/widgets", "focus");
    expectSpawnExit(out, 0);
    expect(out.stdout.toString()).toContain(
      "valid individual priorities record",
    );
  });

  test("a reference naming the checkout by its record's scope is refused", () => {
    const out = validate(checkout(), "platform");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("repository:platform:missing");
  });

  test("a reference to another scope is refused when origin is unavailable", () => {
    const out = validate(checkout(null), "acme/widgets", "missing");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("identity is unavailable");
    expect(out.stdout.toString()).toContain("repository:acme/widgets:missing");
  });

  test("an existing reference to another scope is refused when origin is unavailable", () => {
    const out = validate(checkout(null), "acme/widgets", "focus");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("identity is unavailable");
    expect(out.stdout.toString()).toContain("repository:acme/widgets:focus");
  });

  test("a reference reached through the repository record needs a readable origin", () => {
    const cwd = checkout(null);
    writeFileSync(
      join(cwd, ".config", "priorities.yaml"),
      REPOSITORY.replace(
        '    epics:\n      - scope: acme/widgets\n        keys: ["#100"]',
        "    refs:\n      - level: repository\n        scope: acme/widgets\n        id: missing",
      ),
    );
    const out = validate(cwd, "Platform", "focus");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("identity is unavailable");
    expect(out.stdout.toString()).toContain("repository:acme/widgets:missing");
  });

  test("a local-path origin does not supply a repository slug", () => {
    const out = validate(checkout("../mirrors/widgets.git"), "acme/widgets");
    expectSpawnExit(out, 1);
    expect(out.stdout.toString()).toContain("identity is unavailable");
    expect(out.stdout.toString()).toContain("repository:acme/widgets:missing");
  });

  test("a reference naming the readable record's own scope passes without origin", () => {
    const out = validate(checkout(null), "platform", "focus");
    expectSpawnExit(out, 0);
    expect(out.stdout.toString()).toContain(
      "valid individual priorities record",
    );
  });

  test("a record with selectors only passes without origin", () => {
    const out = Bun.spawnSync(
      [
        "bun",
        SCRIPT,
        "validate",
        "--local",
        "--file",
        write(home(), INDIVIDUAL),
      ],
      { cwd: checkout(null), stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(out, 0);
    expect(out.stdout.toString()).toContain(
      "valid individual priorities record",
    );
  });
});

const VALID: LocalPrioritiesRead = {
  path: "/h/priorities.local.yaml",
  state: "valid",
  record: {
    level: "individual",
    scope: "me",
    revision: 3,
    objectives: [objective("focus", "core", ["#200"], 1)],
  },
};

/** The valid record with one objective, `theirs`, referencing a repository objective. */
const referencing = (
  cls: "core" | "peripheral",
  id: string,
): LocalPrioritiesRead => ({
  ...VALID,
  record: {
    ...VALID.record,
    objectives: [
      {
        id: "theirs",
        class: cls,
        purpose: "p",
        endState: "e",
        owner: "me",
        refs: [{ level: "repository", scope: SCOPE, id }],
      },
    ],
  },
});

describe("the records a repository's ranking uses", () => {
  const repoRecord = record();
  const repo = { slug: SCOPE, scope: SCOPE, record: repoRecord };

  test("with no file, the repository's record, blocked as it is", () => {
    const absent: LocalPrioritiesRead = {
      path: VALID.path,
      state: "absent",
      why: "absent",
    };
    expect(effectiveRecords(absent, repo, null)).toEqual({
      records: [repoRecord],
      blocked: null,
      governs: false,
    });
    expect(effectiveRecords(absent, repo, "newest blocked").blocked).toBe(
      "newest blocked",
    );
  });

  test("an invalid file blocks allocation and never falls back to the repository's record", () => {
    const out = effectiveRecords(
      { path: VALID.path, state: "invalid", why: "it is not YAML" },
      repo,
      null,
    );
    expect(out.records).toEqual([]);
    expect(out.blocked).toContain("individual priorities file is invalid");
    expect(out.blocked).toContain("it is not YAML");
  });

  test("a record that names the repository replaces its record", () => {
    const out = effectiveRecords(
      VALID,
      repo,
      "the repository's newest is blocked",
    );
    expect(out.governs).toBe(true);
    expect(out.blocked).toBeNull();
    expect(out.records.map((r) => r.level)).toEqual(["individual"]);
    // #200 is the repository's tactical epic; the individual record makes it core
    // and drops the repository's own #100 objective from the effective record.
    expect(out.records[0]?.objectives).toEqual([
      expect.objectContaining({
        id: "focus",
        class: "core",
        epics: [{ scope: SCOPE, keys: ["#200"] }],
      }),
    ]);
  });

  test("a reference to a repository objective takes its selectors", () => {
    const local = referencing("peripheral", "core-goal");
    const out = effectiveRecords(local, repo, null);
    expect(out.governs).toBe(true);
    expect(out.records[0]?.objectives[0]).toMatchObject({
      id: "theirs",
      class: "peripheral",
      epics: [{ scope: SCOPE, keys: ["#100"] }],
    });
    expect(out.records[0]?.objectives[0]?.refs).toBeUndefined();
  });

  test("a reference this repository's record cannot resolve blocks allocation", () => {
    const local = referencing("core", "missing");
    const out = effectiveRecords(local, repo, null);
    expect(out.governs).toBe(true);
    expect(out.records).toEqual([]);
    expect(out.blocked).toContain(`references repository:${SCOPE}:missing`);
    // With no repository record, its objectives cannot resolve either.
    expect(
      effectiveRecords(local, { ...repo, record: null }, null).blocked,
    ).toContain("is infeasible");
  });

  test("a transitive reference to a missing repository objective blocks allocation", () => {
    const via = {
      id: "via",
      class: "core" as const,
      purpose: "p",
      endState: "e",
      owner: "me",
      refs: [{ level: "repository" as const, scope: SCOPE, id: "missing" }],
    };
    const local: LocalPrioritiesRead = {
      ...VALID,
      record: {
        ...VALID.record,
        objectives: [
          via,
          {
            id: "front",
            class: "core",
            purpose: "p",
            endState: "e",
            owner: "me",
            refs: [
              {
                level: "individual" as const,
                scope: VALID.record.scope,
                id: "via",
              },
            ],
          },
        ],
      },
    };
    const out = effectiveRecords(local, repo, null);
    expect(out.governs).toBe(true);
    expect(out.blocked).toContain("is infeasible");
  });

  test("a reference blocked because the repository's own record is unusable says so", () => {
    const local = referencing("core", "core-goal");
    const out = effectiveRecords(
      local,
      { ...repo, record: null },
      "the newest revision is infeasible",
    );
    expect(out.blocked).toContain(
      "the repository's own record is not usable: the newest revision is infeasible",
    );
  });

  test("a record that names nothing of the repository leaves its record in charge", () => {
    const elsewhere = { slug: "acme/other", scope: "acme/other", record: null };
    expect(effectiveRecords(VALID, elsewhere, null)).toEqual({
      records: [],
      blocked: null,
      governs: false,
    });
  });

  test("a reference by checkout slug resolves and flattens against a differently scoped record", () => {
    const platformRecord = { ...repoRecord, scope: "platform" };
    const aliasedRepo = {
      slug: "acme/widgets",
      scope: "platform",
      record: platformRecord,
    };
    const mixedCaseLocal: LocalPrioritiesRead = {
      ...VALID,
      record: {
        ...VALID.record,
        objectives: [
          {
            id: "theirs",
            class: "peripheral",
            purpose: "p",
            endState: "e",
            owner: "me",
            refs: [
              { level: "repository", scope: "Acme/Widgets", id: "core-goal" },
            ],
          },
        ],
      },
    };
    const out = effectiveRecords(mixedCaseLocal, aliasedRepo, null);
    expect(out.governs).toBe(true);
    expect(out.blocked).toBeNull();
    expect(out.records[0]?.objectives[0]).toMatchObject({
      id: "theirs",
      class: "peripheral",
      epics: [{ scope: SCOPE, keys: ["#100"] }],
    });
    expect(out.records[0]?.objectives[0]?.refs).toBeUndefined();
  });

  test("a cycle crossing between the record scope and checkout slug blocks allocation", () => {
    const cyclicRecord = {
      ...repoRecord,
      scope: "platform",
      objectives: [
        {
          id: "loop",
          class: "core" as const,
          purpose: "p",
          endState: "e",
          owner: "o",
          refs: [
            { level: "repository" as const, scope: "acme/widgets", id: "loop" },
          ],
        },
      ],
    };
    const cyclicRepo = {
      slug: "acme/widgets",
      scope: "platform",
      record: cyclicRecord,
    };
    const local: LocalPrioritiesRead = {
      ...VALID,
      record: {
        ...VALID.record,
        objectives: [
          {
            id: "front",
            class: "core",
            purpose: "p",
            endState: "e",
            owner: "me",
            refs: [{ level: "repository", scope: "platform", id: "loop" }],
          },
        ],
      },
    };
    const out = effectiveRecords(local, cyclicRepo, null);
    expect(out.governs).toBe(true);
    expect(out.blocked).toContain("cycle");
  });
});
