/** One case gives one manifest: rebuilt, in another process, and whatever the repository became since. */
import { afterAll, beforeAll, describe, expect, it, jest } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  openSecretScope,
  rememberSecret,
} from "../../plugin/shared/credentials.ts";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import { canonicalJson, digestOf, sha256 } from "./canonical.ts";
import type { CaseSnapshot } from "./contract.ts";
import {
  changedPathsReader,
  type EvidenceReader,
  type ReaderResult,
} from "./readers.ts";
import { policyDigest, type SanitizePolicy, unsafeString } from "./sanitize.ts";
import type { History } from "./history.ts";
import { buildSnapshot } from "./snapshot.ts";
import {
  type Comparison,
  comparison,
  GIT_ENV,
  gitIn,
  scratch,
  scratchRepo,
} from "./test-repo.ts";

const MARKER = ["marker", "outside", "0451"].join("-");
const policy: SanitizePolicy = { version: 1, exact: [MARKER] };
const MAIL = ["someone", "example.com"].join("@");

/** Reads the settings file at both commits, so evidence carries file content too. */
const settingsReader: EvidenceReader = {
  name: "settings",
  version: "3",
  async read(history) {
    const text = async (revision: "base" | "head") => {
      const got = await history.readFile(revision, "plugin/settings.ts", 1000);
      return got.ok ? new TextDecoder().decode(got.value.bytes) : null;
    };
    const facts = { base: await text("base"), head: await text("head") };
    return { coverage: "complete", facts };
  },
};

const giving = (
  result: ReaderResult | (() => Promise<ReaderResult>),
  name = "given",
): EvidenceReader => ({
  name,
  version: "1",
  read: typeof result === "function" ? result : async () => result,
});

const raw = (
  of: Pick<Comparison, "base" | "head">,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  study: "pilot-v1",
  instance: "service-tests",
  case: "D",
  repository: "example/app",
  base: of.base,
  head: of.head,
  scope: "services/example",
  observedAt: "2026-12-16T01:00+01:00",
  required: ["settings", "changed_paths"],
  ...over,
});

const shared = comparison();

async function build(
  of: Comparison = shared,
  over: Record<string, unknown> = {},
  readers: EvidenceReader[] = [changedPathsReader, settingsReader],
): ReturnType<typeof buildSnapshot> {
  const source = { gitDir: of.repo.gitDir, repository: "example/app" };
  return await buildSnapshot(raw(of, over), source, readers, policy);
}

async function built(...args: Parameters<typeof build>): Promise<CaseSnapshot> {
  const got = await build(...args);
  if (!got.ok) throw new Error(`${got.failure.code}: ${got.failure.reason}`);
  return got.value;
}

/** The snapshot of a case whose one required reader is `reader`. */
const only = (reader: EvidenceReader) =>
  build(shared, { required: [reader.name] }, [reader]);

/** Everything a snapshot states, as text. */
const written = ({ manifest, digest, contents }: CaseSnapshot): string =>
  canonicalJson({ manifest, digest, contents: Object.fromEntries(contents) });

afterAll(() => {
  const left = readdirSync(tmpdir()).filter((name) =>
    name.startsWith("jig-history-"),
  );
  expect(left).toEqual([]);
});

describe("a snapshot", () => {
  it("records the case, each reader's evidence and the digests that bind them", async () => {
    const { manifest, digest, contents } = await built();
    const fields = {
      repository: "example/app",
      revision: shared.head,
      scope: "services/example",
      observedAt: "2026-12-16T00:00:00.000Z",
      coverage: "complete",
      gap: null,
    };
    const content = (id: string) => contents.get(id) ?? "";
    expect(manifest).toEqual({
      version: 1,
      study: "pilot-v1",
      instance: "service-tests",
      case: "D",
      repository: "example/app",
      base: shared.base,
      head: shared.head,
      scope: "services/example",
      observedAt: "2026-12-16T00:00:00.000Z",
      sanitizer: policyDigest(policy),
      evidence: [
        {
          ...fields,
          id: "changed_paths",
          readerVersion: "1",
          digest: sha256(content("changed_paths")),
          bytes: Buffer.byteLength(content("changed_paths")),
        },
        {
          ...fields,
          id: "settings",
          readerVersion: "3",
          digest: sha256(content("settings")),
          bytes: Buffer.byteLength(content("settings")),
        },
      ],
      status: "complete",
      missing: [],
    } as never);
    expect(digest).toBe(digestOf(manifest));
    expect(content("settings")).toBe(
      '{"base":"export const on = true;\\n","head":"export const on = false;\\n"}',
    );
    const { changes } = JSON.parse(content("changed_paths"));
    expect(changes).toContainEqual({
      status: "renamed",
      path: "docs/unix.md",
      from: "docs/windows.md",
    });
    expect(unsafeString(manifest, policy)).toBeNull();
  });

  it("is the same when it is built again", async () => {
    expect(written(await built())).toBe(written(await built()));
    const reordered = await built(shared, {
      required: ["changed_paths", "settings"],
      observedAt: "2026-12-16T00:00:00Z",
    });
    expect(written(reordered)).toBe(written(await built()));
  });

  it("changes its digest with the case, the observation time and the policy", async () => {
    const digests = new Set([
      (await built()).digest,
      (await built(shared, { case: "E" })).digest,
      (await built(shared, { observedAt: "2026-12-17T00:00Z" })).digest,
      (await built(shared, { scope: "services/other" })).digest,
      (await built(shared, { required: ["changed_paths"] })).digest,
    ]);
    const other = await buildSnapshot(
      raw(shared),
      { gitDir: shared.repo.gitDir, repository: "example/app" },
      [changedPathsReader, settingsReader],
      { version: 1, exact: [] },
    );
    if (other.ok) digests.add(other.value.digest);
    expect(digests.size).toBe(6);
  });

  it("is the same in another process, with another environment", async () => {
    const here = import.meta.dir;
    const dir = scratch("procedures-rebuild");
    writeFileSync(
      join(dir, "rebuild.ts"),
      `
      import { changedPathsReader } from ${JSON.stringify(join(here, "readers.ts"))};
      import { buildSnapshot } from ${JSON.stringify(join(here, "snapshot.ts"))};
      import { rememberSecret } from ${JSON.stringify(join(here, "../../plugin/shared/credentials.ts"))};
      rememberSecret("plugin/settings.ts");
      const got = await buildSnapshot(
        ${JSON.stringify(raw(shared, { required: ["changed_paths"] }))},
        { gitDir: ${JSON.stringify(shared.repo.gitDir)}, repository: "example/app" },
        [changedPathsReader],
        ${JSON.stringify(policy)},
      );
      console.log(JSON.stringify(got.ok ? { digest: got.value.digest, manifest: got.value.manifest, contents: [...got.value.contents] } : got.failure));
      `,
    );
    const result = spawnSync(
      process.execPath,
      ["--no-env-file", join(dir, "rebuild.ts")],
      {
        cwd: dir,
        env: {
          PATH: GIT_ENV.PATH,
          TMPDIR: dir,
          HOME: dir,
          TZ: "Asia/Tokyo",
          LANG: "tr_TR.UTF-8",
        },
      },
    );
    expectSpawnExit({ ...result, exitCode: result.status }, 0);
    const mine = await built(shared, { required: ["changed_paths"] });
    expect(JSON.parse(result.stdout)).toEqual({
      digest: mine.digest,
      manifest: mine.manifest,
      contents: [...mine.contents],
    });
  });
});

describe("what happens to the repository afterwards changes nothing", () => {
  /** What ordinary git answers for the same change from inside the repository. */
  const ordinary = ({ repo, base, head }: Comparison): string =>
    repo.git("diff-tree", "-r", "-M", "--name-status", base, head);
  const parents = ({ repo, head }: Comparison): string =>
    repo.git("rev-list", "--parents", "-n1", head);

  interface Later {
    what: string;
    act: (of: Comparison) => void;
    /** Something ordinary git answers otherwise afterwards, which shows the change took hold. */
    shows?: (of: Comparison) => string;
  }
  const later: Later[] = [
    {
      what: "later commits that undo it",
      act: ({ repo }) => {
        repo.git("revert", "--no-edit", "HEAD");
        repo.write("plugin/settings.ts", "export const on = null;\n");
        repo.commit("the fix");
      },
      shows: ({ repo }) => repo.git("rev-parse", "HEAD"),
    },
    {
      what: "a replacement for the head commit, its tree and a file",
      act: ({ repo, base, head }) => {
        const blob = repo.git("rev-parse", `${head}:plugin/settings.ts`);
        const other = gitIn(
          repo.dir,
          ["hash-object", "-w", "--stdin"],
          "replaced\n",
        );
        repo.git("replace", blob, other);
        repo.git("replace", `${head}^{tree}`, `${base}^{tree}`);
      },
      shows: ({ repo, base, head }) =>
        ordinary({ repo, base, head }) +
        repo.git("cat-file", "blob", `${base}:plugin/settings.ts`),
    },
    {
      what: "a replacement that gives the head another parent",
      act: ({ repo, head }) => {
        repo.git("replace", "--graft", head);
      },
      shows: parents,
    },
    {
      what: "a graft that gives the head another parent",
      act: ({ repo, head }) => {
        mkdirSync(join(repo.gitDir, "info"), { recursive: true });
        writeFileSync(join(repo.gitDir, "info/grafts"), `${head}\n`);
      },
      shows: parents,
    },
    {
      what: "a shallow boundary at the head",
      act: ({ repo, head }) => {
        writeFileSync(join(repo.gitDir, "shallow"), `${head}\n`);
      },
      shows: parents,
    },
    {
      what: "attributes in the checkout",
      act: ({ repo }) => repo.write(".gitattributes", "* binary\n"),
      shows: ordinary,
    },
    {
      what: "attributes beside the objects",
      act: ({ repo }) => {
        mkdirSync(join(repo.gitDir, "info"), { recursive: true });
        writeFileSync(join(repo.gitDir, "info/attributes"), "* binary\n");
      },
      shows: ordinary,
    },
    {
      what: "local configuration",
      act: ({ repo }) => {
        writeFileSync(join(repo.gitDir, "order"), "src/**\n");
        for (const [name, value] of [
          ["diff.renames", "false"],
          ["diff.renameLimit", "1"],
          ["diff.orderFile", join(repo.gitDir, "order")],
          ["diff.external", "false"],
          ["diff.noprefix", "true"],
          ["core.quotePath", "true"],
          ["core.abbrev", "4"],
          ["core.attributesFile", join(repo.gitDir, "order")],
        ] as const)
          repo.git("config", name, value);
      },
      shows: ({ repo, base, head }) =>
        repo.git("diff", "--name-status", base, head),
    },
    {
      what: "a dirty checkout and index",
      act: ({ repo }) => {
        repo.write("plugin/settings.ts", "export const on = undefined;\n");
        repo.git("rm", "-q", "--cached", "kept.txt");
      },
      shows: ({ repo }) => repo.git("status", "--porcelain"),
    },
    {
      what: "its objects packed and its refs gone",
      act: ({ repo }) => {
        repo.git("repack", "-adq");
        repo.git("prune-packed", "-q");
        repo.git("commit-graph", "write", "--reachable");
        repo.git("checkout", "-q", "--detach");
        repo.git("branch", "-D", "main");
      },
      shows: ({ repo }) => repo.git("count-objects"),
    },
  ];

  let before: string;
  beforeAll(async () => {
    before = written(await built(comparison()));
  });

  for (const { what, act, shows } of later)
    it(`not ${what}`, async () => {
      const of = comparison();
      expect(written(await built(of))).toBe(before);
      const seen = shows?.(of);
      act(of);
      if (shows) expect(shows(of)).not.toBe(seen);
      expect(written(await built(of))).toBe(before);
    });
});

describe("the case input", () => {
  for (const key of ["selectionReason", "control", "laterFix", "grade", "x y"])
    it(`is refused with the name of an unknown field: ${key}`, async () => {
      expect(await build(shared, { [key]: "a known incident" })).toEqual({
        ok: false,
        failure: {
          code: "invalid",
          reason: `$ has a field no case has: ${JSON.stringify(key)}`,
        },
      });
    });

  it("is refused without repeating what an unknown field's name may hold", async () => {
    const got = await build(shared, { [`${MARKER} ${"n".repeat(99)}`]: 1 });
    expect(got.ok ? "" : got.failure.reason).toBe(
      `$ has a field no case has: "<redacted> ${"n".repeat(53)}"`,
    );
  });

  it("is refused for a field JSON would not show", async () => {
    const hidden = raw(shared);
    Object.defineProperty(hidden, "grade", { value: 1, enumerable: false });
    const symbol = { ...raw(shared), [Symbol("grade")]: 1 };
    for (const given of [hidden, symbol]) {
      const source = { gitDir: shared.repo.gitDir, repository: "example/app" };
      const got = await buildSnapshot(given, source, [], policy);
      expect(got.ok ? "" : got.failure.reason).toContain("grade");
    }
  });

  const wrong: [string, Record<string, unknown>][] = [
    ["study", { study: "" }],
    ["study", { study: 1 }],
    ["study", { study: "s".repeat(65) }],
    ["instance", { instance: "two words" }],
    ["instance", { instance: undefined }],
    ["case", { case: "../x" }],
    ["case", { case: null }],
    ["repository", { repository: "app" }],
    ["repository", { repository: "https://example.com/app" }],
    ["repository", { repository: "example/.." }],
    ["base", { base: "main" }],
    ["head", { head: shared.head.toUpperCase() }],
    ["scope", { scope: " " }],
    ["scope", { scope: "two\nlines" }],
    ["scope", { scope: "s".repeat(257) }],
    ["observedAt", { observedAt: "2026-12-16" }],
    ["observedAt", { observedAt: "2026-12-16T00:00" }],
    ["observedAt", { observedAt: "2026-02-30T00:00Z" }],
    ["observedAt", { observedAt: 0 }],
    ["required", { required: [] }],
    ["required", { required: "changed_paths" }],
    ["required", { required: ["changed_paths", "changed_paths"] }],
    ["required", { required: ["Changed Paths"] }],
    ["required", { required: Array.from({ length: 33 }, (_, i) => `r${i}`) }],
  ];
  for (const [field, over] of wrong)
    it(`is refused for ${field}: ${JSON.stringify(over).slice(0, 60)}`, async () => {
      const got = await build(shared, over);
      expect(got).toMatchObject({
        ok: false,
        failure: {
          code: "invalid",
          reason: expect.stringMatching(
            new RegExp(`^\\$\\.${field}(?:\\[\\d+\\])? `),
          ),
        },
      });
    });

  it("is refused when it is no object, or a field holds what may not leave", async () => {
    const source = { gitDir: shared.repo.gitDir, repository: "example/app" };
    for (const given of [null, [], "case", new Map()])
      expect(await buildSnapshot(given, source, [], policy)).toMatchObject({
        ok: false,
        failure: { code: "invalid" },
      });
    for (const scope of [
      `at ${MARKER}`,
      MAIL,
      "password=hunter-22",
      "a\u0007",
    ]) {
      const got = await build(shared, { scope });
      expect(got).toMatchObject({ ok: false, failure: { code: "invalid" } });
      expect(got.ok ? "" : got.failure.reason).not.toContain(scope);
    }
  });

  it("is refused for commits that are no comparison, or that cannot be read", async () => {
    const swapped = { base: shared.head, head: shared.base };
    expect(await build(shared, swapped)).toMatchObject({
      failure: { code: "invalid" },
    });
    const gone = { head: "0123456789abcdef0123456789abcdef01234567" };
    expect(await build(shared, gone)).toMatchObject({
      failure: { code: "unreadable" },
    });
  });

  it("is refused when git fails a reader, whatever the reader made of it", async () => {
    const { repo, base, head } = comparison();
    repo.git("config", "uploadpack.allowFilter", "true");
    const parent = scratch("procedures-blobless");
    const from = `file://${repo.dir}`;
    gitIn(parent, ["clone", "-q", "--bare", "--filter=blob:none", from, "p"]);
    const source = { gitDir: join(parent, "p"), repository: "example/app" };
    const throws: EvidenceReader = {
      ...settingsReader,
      async read(history) {
        await history.readFile("head", "kept.txt", 100);
        throw new Error("no settings");
      },
    };
    for (const [reader, what] of [
      [changedPathsReader, "the changed paths"],
      // It states a file it cannot read as null and calls that complete.
      [settingsReader, "a file at the base"],
      [throws, "a file at the head"],
    ] as const)
      expect(
        await buildSnapshot(
          raw({ base, head }, { required: [reader.name] }),
          source,
          [reader],
          policy,
        ),
      ).toEqual({
        ok: false,
        failure: {
          code: "unreadable",
          reason: `example/app: ${what} could not be read`,
          cause: expect.objectContaining({ reason: "git exited 128" }),
        },
      });
  });

  it("keeps a gap that is a property of the commits", async () => {
    const repo = scratchRepo();
    const base = repo.commit("one");
    const blob = gitIn(repo.dir, ["hash-object", "-w", "--stdin"], "x");
    const odd = Buffer.concat([
      Buffer.from(`100644 blob ${blob}\tb`),
      Buffer.from([0xff, 0x00]),
    ]);
    const tree = gitIn(repo.dir, ["mktree", "-z"], odd);
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const over = { required: ["changed_paths"] };
    const { manifest } = await built({ repo, base, head }, over);
    expect(manifest.evidence[0]?.gap).toBe(
      "example/app: a changed path is not valid UTF-8",
    );
  });

  it("may not name another repository than the one its source is", async () => {
    const over = { repository: "example/other" };
    expect(await build(shared, over, [])).toMatchObject({
      ok: false,
      failure: { code: "invalid" },
    });
  });

  it("may name any repository a forge can, and a reader by one letter", async () => {
    const over = { repository: "Example_1/.github", required: ["P"] };
    const got = await buildSnapshot(
      raw(shared, over),
      { gitDir: shared.repo.gitDir, repository: over.repository },
      [],
      policy,
    );
    expect(got.ok && got.value.manifest).toMatchObject({
      repository: "Example_1/.github",
      missing: ["P"],
    });
  });

  it("cannot be changed by a reader", async () => {
    const meddler: EvidenceReader = {
      name: "meddler",
      version: "1",
      async read(_history, input) {
        (input.required as string[]).push("more");
        return { coverage: "complete", facts: {} };
      },
    };
    const got = await only(meddler);
    expect(got.ok && got.value.manifest.evidence[0]).toMatchObject({
      coverage: "unavailable",
      gap: "reader failed",
    });
  });
});

describe("readers", () => {
  it("run only when required, in name order, whatever order they came in", async () => {
    const ran: string[] = [];
    const named = (name: string) =>
      giving(async () => {
        ran.push(name);
        return { coverage: "complete", facts: name };
      }, name);
    const { manifest } = await built(shared, { required: ["c", "B", "a"] }, [
      named("a"),
      named("unasked"),
      named("c"),
      named("B"),
    ]);
    expect(ran).toEqual(["B", "a", "c"]);
    expect(manifest.evidence.map((one) => one.id)).toEqual(["B", "a", "c"]);
  });

  it("may not share a name", async () => {
    const pair = [
      changedPathsReader,
      giving({ coverage: "complete", facts: 1 }, "changed_paths"),
    ];
    expect(await build(shared, {}, pair)).toMatchObject({
      ok: false,
      failure: {
        code: "invalid",
        reason: "two readers are named changed_paths",
      },
    });
  });

  it("that are required and not installed leave a gap, and the case incomplete", async () => {
    const { manifest, contents } = await built(shared, {
      required: ["workflow_scope", "changed_paths", "other"],
    });
    expect(manifest.status).toBe("incomplete");
    expect(manifest.missing).toEqual(["other", "workflow_scope"]);
    expect(manifest.evidence[2]).toEqual({
      id: "workflow_scope",
      readerVersion: "none",
      repository: "example/app",
      revision: shared.head,
      scope: "services/example",
      observedAt: "2026-12-16T00:00:00.000Z",
      digest: null,
      bytes: 0,
      coverage: "unavailable",
      gap: "reader not installed",
    });
    expect([...contents.keys()]).toEqual(["changed_paths"]);
  });

  const broken: [string, EvidenceReader][] = [
    [
      "throws",
      giving(() => {
        throw new Error(`at ${MARKER}`);
      }),
    ],
    ["rejects", giving(() => Promise.reject(new Error(`at ${MARKER}`)))],
    ["gives nothing", giving(undefined as never)],
    [
      "gives a gap that is no text",
      giving({ coverage: "unavailable", gap: { MARKER } } as never),
    ],
  ];
  for (const [what, reader] of broken)
    it(`that ${what} are unavailable, with nothing of what went wrong`, async () => {
      const got = await only(reader);
      if (!got.ok) throw new Error(got.failure.reason);
      expect(got.value.manifest).toMatchObject({
        status: "incomplete",
        missing: ["given"],
        evidence: [
          {
            coverage: "unavailable",
            gap: "reader failed",
            digest: null,
            bytes: 0,
            readerVersion: "1",
          },
        ],
      });
      expect(written(got.value)).not.toContain(MARKER);
    });

  const defects: [string, ReaderResult][] = [
    [
      "facts JSON cannot hold",
      { coverage: "complete", facts: { at: new Map([[MARKER, 1]]) } },
    ],
    ["no facts", { coverage: "complete", facts: undefined }],
    ["another coverage", { coverage: "full", facts: 1 } as never],
  ];
  for (const [what, result] of defects)
    it(`that give ${what} are a defect, which no manifest hides`, async () => {
      const got = await only(giving(result)).catch((error) => error);
      expect(got).toBeInstanceOf(Defect);
      expect(String(got)).not.toContain(MARKER);
    });

  it("that throw are logged, with nothing of the evidence the error quotes", async () => {
    const here = import.meta.dir;
    const dir = scratch("procedures-reader-log");
    writeFileSync(
      join(dir, "throws.ts"),
      `
      import { buildSnapshot } from ${JSON.stringify(join(here, "snapshot.ts"))};
      const reader = { name: "given", version: "1", read: async () => {
        throw new Error("no such row at ${MARKER} of ${MAIL}");
      } };
      const got = await buildSnapshot(
        ${JSON.stringify(raw(shared, { required: ["given"] }))},
        { gitDir: ${JSON.stringify(shared.repo.gitDir)}, repository: "example/app" },
        [reader],
        ${JSON.stringify(policy)},
      );
      console.log(got.ok && got.value.manifest.evidence[0].gap);
      `,
    );
    const result = spawnSync(
      process.execPath,
      ["--no-env-file", join(dir, "throws.ts")],
      {
        cwd: dir,
        env: { PATH: GIT_ENV.PATH, TMPDIR: dir, HOME: dir, JIG_LOG: "debug" },
      },
    );
    expectSpawnExit({ ...result, exitCode: result.status }, 0);
    expect(result.stdout).toBe("reader failed\n");
    expect(result.stderr).toContain("the given reader failed");
    expect(result.stderr).toContain("no such row at <redacted> of <redacted>");
    expect(result.stderr).toContain("throws.ts:");
    for (const held of [MARKER, MAIL])
      expect(result.stderr).not.toContain(held);
  });

  it("that give part of the facts keep them, and their gap is sanitized", async () => {
    const gap = `${MAIL} at ${MARKER}\u001b[0m\n  moved`;
    const got = await only(giving({ coverage: "partial", facts: [1], gap }));
    expect(got.ok && got.value.manifest).toMatchObject({
      status: "incomplete",
      missing: ["given"],
      evidence: [
        {
          coverage: "partial",
          gap: "<redacted> at <redacted>[0m moved",
          digest: sha256("[1]"),
          bytes: 3,
        },
      ],
    });
    const silent = await only(giving({ coverage: "unavailable", gap: " " }));
    expect(silent.ok && silent.value.manifest.evidence[0]?.gap).toBe(
      "no reason given",
    );
    const long = await only(
      giving({ coverage: "unavailable", gap: "x".repeat(5000) }),
    );
    expect(long.ok && long.value.manifest.evidence[0]?.gap).toHaveLength(200);
  });

  it("whose gap reads as an account only once it is cut leave no such text", async () => {
    const account = `acct-${"0123456789abcdef"}`;
    const gap = `${"x".repeat(199 - account.length)} ${account}0123`;
    expect(gap.slice(0, 200)).toEndWith(account);
    const got = await only(giving({ coverage: "unavailable", gap }));
    if (!got.ok) throw new Error(got.failure.reason);
    expect(got.value.manifest.evidence[0]?.gap).toEndWith("x <redacted>");
    expect(unsafeString(got.value.manifest, policy)).toBeNull();
  });
});

describe("evidence", () => {
  const cases: [string, unknown, string][] = [
    ["in a value", { a: [`x ${MARKER}`] }, "$.a[0]"],
    ["in a key", { a: { [MARKER]: 1 } }, "$.a.<key 1>"],
    [
      "split by a control character",
      [`${MARKER.slice(0, 3)}\u0000${MARKER.slice(3)}`],
      "$[0]",
    ],
    ["written as JSON inside a string", JSON.stringify({ a: MARKER }), "$"],
    [
      "spelled with an escape in a line of JSON",
      { lines: `{"a":1}\n{"at":"\\u006d${MARKER.slice(1)}"}\n` },
      "$.lines",
    ],
  ];
  for (const [where, facts, place] of cases)
    it(`with a value the policy names refuses the case: ${where}`, async () => {
      const got = await only(giving({ coverage: "complete", facts }));
      expect(got).toEqual({
        ok: false,
        failure: {
          code: "unsafe-evidence",
          reason: `given: ${place} holds a value the policy names`,
        },
      });
    });

  it("with a path that spells such a value in escapes refuses the case", async () => {
    const repo = scratchRepo();
    const base = repo.commit("one");
    const blob = gitIn(repo.dir, ["hash-object", "-w", "--stdin"], "x");
    const name = `x\\u006d${MARKER.slice(1)}`;
    const tree = gitIn(
      repo.dir,
      ["mktree", "-z"],
      `100644 blob ${blob}\t${name}\0`,
    );
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const over = { required: ["changed_paths"] };
    expect(await build({ repo, base, head }, over)).toMatchObject({
      ok: false,
      failure: { code: "unsafe-evidence" },
    });
  });

  it("with a pattern hit is masked and partial, so the case is incomplete", async () => {
    const facts = { owner: MAIL, list: ["password: hunter-22 x", "kept"] };
    const got = await only(giving({ coverage: "complete", facts }));
    if (!got.ok) throw new Error(got.failure.reason);
    const { manifest, contents } = got.value;
    expect(manifest.status).toBe("incomplete");
    expect(manifest.evidence[0]).toMatchObject({
      coverage: "partial",
      gap: "redacted",
    });
    const content = contents.get("given") ?? "";
    expect(content).toBe(
      '{"list":["password=<redacted> x","kept"],"owner":"<redacted>"}',
    );
    expect(manifest.evidence[0]?.digest).toBe(sha256(content));
    expect(unsafeString(JSON.parse(content), policy)).toBeNull();
  });

  it("that lost control characters is partial too, and says which loss it was", async () => {
    const facts = ["a\r\nb", MAIL];
    const got = await only(giving({ coverage: "partial", facts, gap: "half" }));
    expect(got.ok && got.value.manifest.evidence[0]?.gap).toBe(
      "half; redacted; control characters removed",
    );
  });

  it("over its bound is dropped whole, never cut", async () => {
    const bound = 256 * 1024;
    const fits = "x".repeat(bound - 2);
    const full = await only(giving({ coverage: "complete", facts: fits }));
    expect(full.ok && full.value.manifest.evidence[0]).toMatchObject({
      coverage: "complete",
      bytes: bound,
    });
    // Over as it came, over in bytes alone, and over only once masked. What is dropped is not searched.
    for (const facts of [
      `${fits}x`,
      `${MARKER}${"é".repeat(bound / 2)}`,
      `token:y ${"x".repeat(bound - 10)}`,
    ]) {
      const got = await only(giving({ coverage: "complete", facts }));
      if (!got.ok) throw new Error(got.failure.reason);
      expect(got.value.manifest).toMatchObject({
        status: "incomplete",
        evidence: [
          { coverage: "partial", gap: "truncated", digest: null, bytes: 0 },
        ],
      });
      expect(got.value.contents.size).toBe(0);
    }
  });

  it("is kept as deep as canonical JSON nests, and is no evidence below that", async () => {
    const nested = (levels: number): unknown =>
      levels === 0 ? [] : [nested(levels - 1)];
    const asked = async (facts: unknown) => {
      const got = await only(giving({ coverage: "complete", facts }));
      return got.ok && got.value.manifest.evidence[0]?.gap;
    };
    expect(await asked(nested(99))).toBeNull();
    expect(await asked(nested(100))).toContain("nest too deep");
    expect(await asked(JSON.parse('{"a":[1e999]}'))).toContain("no text for");
  });

  it("is the same whatever secrets this process remembers", async () => {
    const clean = await built();
    const close = openSecretScope("snapshot-test");
    try {
      rememberSecret("export const on = true;");
      rememberSecret("plugin/settings.ts");
      expect(written(await built())).toBe(written(clean));
    } finally {
      close();
    }
  });

  it("comes from the two commits alone, whatever a reader asks for", async () => {
    const of = comparison();
    of.repo.write("later.txt", "the fix\n");
    const later = of.repo.commit("later");
    const curious: EvidenceReader = {
      name: "curious",
      version: "1",
      async read(history) {
        const asked = await Promise.all(
          ["base", "head", later, "HEAD", "main"].map(async (revision) => {
            const got = await history.readFile(
              revision as "head",
              "later.txt",
              100,
            );
            return got.ok ? "read" : got.failure.code;
          }),
        );
        return { coverage: "complete", facts: asked };
      },
    };
    const got = await built(of, { required: ["curious"] }, [curious]);
    expect(got.contents.get("curious")).toBe(
      JSON.stringify(new Array(5).fill("not-found")),
    );
  });

  it("stops a stalled reader when cancelled and closes its temporary history", async () => {
    const controller = new AbortController();
    const stalled: EvidenceReader = {
      name: "stalled",
      version: "1",
      read: () => new Promise<ReaderResult>(() => undefined),
    };
    setTimeout(() => controller.abort(), 50);
    const began = performance.now();
    const got = await buildSnapshot(
      raw(shared, { required: ["stalled"] }),
      { gitDir: shared.repo.gitDir, repository: "example/app" },
      [stalled],
      policy,
      controller.signal,
    );
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(got).toMatchObject({ ok: false, failure: { code: "unreadable" } });
    const left = readdirSync(tmpdir()).filter((name) =>
      name.startsWith("jig-history-"),
    );
    expect(left).toEqual([]);
  }, 5_000);

  it.each([
    ["a stalled reader", 80, 0],
    ["repeated Git reads", 100, 3],
  ] as const)(
    "enforces the total collection deadline on %s and closes history",
    async (_, deadlineMs, reads) => {
      const entered = Promise.withResolvers<{
        history: History;
        signal: AbortSignal;
      }>();
      const cancel = new AbortController();
      const reader: EvidenceReader = {
        name: "stalled",
        version: "1",
        read(history, _input, signal) {
          if (!signal) throw new Error("reader needs the collection signal");
          entered.resolve({ history, signal });
          return new Promise<ReaderResult>(() => undefined);
        },
      };
      jest.useFakeTimers();
      const snapshot = buildSnapshot(
        raw(shared, { required: [reader.name] }),
        { gitDir: shared.repo.gitDir, repository: "example/app" },
        [reader],
        policy,
        cancel.signal,
        deadlineMs,
      );
      try {
        // Charge some of the budget before the real Git setup finishes.
        const setupMs = 5;
        jest.advanceTimersByTime(setupMs);
        const { history, signal } = await Promise.race([
          entered.promise,
          snapshot.then((result) => {
            throw new Error(
              `collection ended before entering the reader: ${JSON.stringify(result)}`,
            );
          }),
        ]);
        for (let i = 0; i < reads; i++) {
          expect(await history.readFile("head", "kept.txt", 100)).toMatchObject(
            { ok: true },
          );
          jest.advanceTimersByTime(30);
        }
        jest.advanceTimersByTime(deadlineMs - setupMs - reads * 30 - 1);
        expect(signal.aborted).toBe(false);
        const pendingRead = reads
          ? history.readFile("head", "kept.txt", 100)
          : undefined;
        jest.advanceTimersByTime(1);
        expect(signal.aborted).toBe(true);
        if (pendingRead)
          expect(await pendingRead).toMatchObject({
            ok: false,
            failure: { code: "unreadable" },
          });
        expect(await snapshot).toMatchObject({
          ok: false,
          failure: {
            code: "unreadable",
            reason: expect.stringContaining(`${deadlineMs} ms`),
          },
        });
        expect(
          readdirSync(tmpdir()).filter((name) =>
            name.startsWith("jig-history-"),
          ),
        ).toEqual([]);
      } finally {
        jest.useRealTimers();
        cancel.abort();
        await snapshot;
      }
    },
    10_000,
  );
});
