/**
 * What the two routing readers say of a change: who owns the tests of its
 * paths, what its tests would be, and every reason the whole suite is owed.
 */
import { describe, expect, it } from "bun:test";
import { ok } from "../../../plugin/shared/outcome.ts";
import { gitIn, type ScratchRepo, scratchRepo } from "../test-repo.ts";
import {
  testOwnershipReader,
  validationPlanReader,
} from "./routing-readers.ts";
import { ALIKE, RULE_FILES, sameRules } from "./routing-rules.ts";
import {
  CATALOG,
  CATALOG_TEXT,
  caseInput,
  factsOf,
  readChange,
  routedChange,
  withHistory,
} from "./test-routing.ts";

const EDIT = "export const changed = 2;\n";

type Edit = Parameters<typeof routedChange>[0];

/** The ownership of a change, by its groups. */
async function ownership(edit: Edit, files?: Record<string, string>) {
  const result = await readChange(
    testOwnershipReader,
    routedChange(edit, files),
  );
  expect(result.coverage).toBe("complete");
  return factsOf(result);
}

async function plan(edit: Edit, files?: Record<string, string>) {
  const result = await readChange(
    validationPlanReader,
    routedChange(edit, files),
  );
  expect(result.coverage).toBe("complete");
  return factsOf(result) as { causes?: unknown; [field: string]: unknown };
}

describe("test_ownership", () => {
  it("groups the changed paths by their areas and says who tests each group", async () => {
    const facts = await ownership({
      "services/orders/main.ts": EDIT,
      "services/orders/extra.ts": EDIT,
      "services/ledger/book.ts": EDIT,
      "services/ledger/deep/leaf.ts": EDIT,
      "services/README.txt": "x\n",
      "release/version.json": "{ }\n",
      "docs/guide.md": "# Other\n",
      "stray/file.txt": "x\n",
    });
    expect(facts).toEqual({
      paths: 8,
      groups: [
        {
          owner: "own-tests",
          areas: ["orders", "services"],
          tests: ["services/orders/"],
          paths: 2,
          under: ["services/orders/"],
        },
        // One place for all of a directory that nothing in has an owner.
        {
          owner: "missing",
          areas: ["services"],
          paths: 3,
          under: ["services/README.txt", "services/ledger/"],
        },
        {
          owner: "every-test",
          areas: ["release"],
          paths: 1,
          under: ["release/version.json"],
        },
        {
          owner: "not-needed",
          areas: ["docs"],
          paths: 1,
          under: ["docs/guide.md"],
        },
        { owner: "no-area", areas: [], paths: 1, under: ["stray/"] },
      ],
    });
  });

  it("owes both names of a rename, each under its own areas", async () => {
    const body = Array.from(
      { length: 20 },
      (_, i) => `export const a${i} = ${i};\n`,
    );
    const text = body.join("");
    const facts = await ownership(
      (repo) => {
        repo.remove("services/billing/moved.ts");
        repo.write("services/ledger/moved.ts", text);
      },
      { "services/billing/moved.ts": text },
    );
    expect(facts).toMatchObject({
      paths: 2,
      groups: [
        { owner: "own-tests", tests: ["services/billing/"], paths: 1 },
        { owner: "missing", under: ["services/ledger/"], paths: 1 },
      ],
    });
  });
});

describe("validation_plan", () => {
  const OWNER = { cause: "missing-test-owner", paths: 1 };

  it("says it is simulated, and narrows a change whose areas own their tests", async () => {
    expect(await plan({ "services/orders/main.ts": EDIT })).toEqual({
      kind: "simulated",
      selects: "some-tests",
      legs: 1,
      test_files: { selected: 2, all: 3 },
      directories: ["services/billing/", "services/orders/"],
      dependent_tests: 0,
      profiles: ["area"],
      separate_suites: [],
    });
  });

  it("selects no test for prose alone", async () => {
    expect(await plan({ "docs/guide.md": "# Other\n" })).toEqual({
      kind: "simulated",
      selects: "no-test",
      legs: 0,
      test_files: { selected: 0, all: 3 },
      profiles: ["docs"],
      separate_suites: [],
    });
  });

  it("names a missing test owner as the only cause, and what the rest would select", async () => {
    expect(
      await plan({
        "services/ledger/book.ts": EDIT,
        "services/billing/bill.ts": EDIT,
      }),
    ).toEqual({
      kind: "simulated",
      selects: "every-test",
      legs: 4,
      test_files: { selected: 3, all: 3 },
      profiles: ["area", "deep"],
      separate_suites: ["browser"],
      causes: [OWNER],
      otherwise: { legs: 1, test_files: 1 },
    });
  });

  it("keeps a file every run loads apart from an owner missing in the same change", async () => {
    for (const [path, text] of [
      ["bunfig.toml", "[test]\npreload = []\n"],
      ["scripts/test.ts", EDIT],
      ["scripts/preload.ts", EDIT],
    ] as const) {
      const alone = await plan({ [path]: `${text}` });
      const loaded = { cause: "loaded-by-every-run", under: [path] };
      expect(alone).toMatchObject({ selects: "every-test" });
      expect(alone.causes).toEqual([loaded]);
      const both = await plan({
        [path]: text,
        "services/ledger/book.ts": EDIT,
      });
      expect(both.causes).toEqual([OWNER, loaded]);
    }
  });

  it("names the area that asks for every test on purpose", async () => {
    const facts = await plan({ "release/version.json": "{ }\n" });
    expect(facts).toMatchObject({ selects: "every-test" });
    expect(facts.causes).toEqual([
      { cause: "deepest-profile", areas: ["release"] },
    ]);
  });

  it("takes an area that declares no profile for the deepest, and says it declares none", async () => {
    const text = CATALOG_TEXT.replace("    validation: {profile: deep}\n", "");
    const facts = await plan(
      { "release/version.json": "{ }\n" },
      { [CATALOG]: text },
    );
    expect(facts.causes).toEqual([
      OWNER,
      { cause: "no-profile", areas: ["release"] },
    ]);
  });

  it("names a path no area matches", async () => {
    const facts = await plan({ "stray/file.txt": "x\n" });
    expect(facts).toMatchObject({ selects: "every-test" });
    expect(facts.causes).toEqual([{ cause: "no-area", paths: 1 }]);
  });

  it("falls back to every test where the list of tests is too long to carry", async () => {
    // Each test names the changed file, so each is listed by its own path.
    const name = (i: number) =>
      `browser-less/${"long-directory-name/".repeat(8)}${i}.test.ts`;
    const many = Object.fromEntries(
      Array.from({ length: 400 }, (_, i) => [
        name(i),
        'import "../../../../../../../../../services/billing/bill.ts";\n',
      ]),
    );
    const text = CATALOG_TEXT.replace(
      '"docs/**"',
      '"docs/**","browser-less/**"',
    );
    const files = { ...many, [CATALOG]: text };
    const facts = await plan({ "services/billing/bill.ts": EDIT }, files);
    expect(facts).toMatchObject({ selects: "every-test", legs: 4 });
    expect(facts.causes).toEqual([{ cause: "list-too-long", most: 65_536 }]);
    expect(facts.otherwise).toMatchObject({ fallback: "list" });
    const both = await plan(
      { "services/billing/bill.ts": EDIT, "services/ledger/book.ts": EDIT },
      files,
    );
    expect(both.causes).toEqual([
      OWNER,
      { cause: "list-too-long", most: 65_536 },
    ]);
  });

  it("falls back to every test where a dependent test has a name no leg can carry", async () => {
    const odd = "services/ledger/odd name.test.ts";
    const facts = await plan(
      { "services/billing/bill.ts": EDIT },
      { [odd]: 'import "../billing/bill.ts";\n' },
    );
    expect(facts).toMatchObject({ selects: "every-test" });
    expect(facts.causes).toEqual([{ cause: "unlistable-test", under: [odd] }]);
    expect(facts.otherwise).toMatchObject({ fallback: "list" });
  });

  it("owes every test where code that every run loads cannot be scanned", async () => {
    const facts = await plan(
      { "services/billing/bill.ts": EDIT },
      { "scripts/preload.ts": "export const = ;\n" },
    );
    expect(facts).toMatchObject({ selects: "every-test" });
    expect(facts.causes).toEqual([{ cause: "unscannable-code" }]);
  });

  it("owes a separate suite that holds a dependent test", async () => {
    const facts = await plan(
      { "services/billing/bill.ts": EDIT },
      { "browser/bill.test.ts": 'import "../services/billing/bill.ts";\n' },
    );
    expect(facts).toMatchObject({
      selects: "some-tests",
      test_files: { selected: 1, all: 3 },
      separate_suites: ["browser"],
    });
  });
});

describe("a selection that cannot be reconstructed", () => {
  const readers = [testOwnershipReader, validationPlanReader];

  async function gaps(change: ReturnType<typeof routedChange>) {
    const found = [];
    for (const reader of readers) {
      const result = await readChange(reader, change);
      found.push([
        result.coverage,
        "gap" in result ? result.gap.replace(/^example\/app: /, "") : null,
      ]);
    }
    return found;
  }

  it("is unavailable without a catalog, or with one that is not valid", async () => {
    const none = routedChange({ [CATALOG]: null });
    const gap = "the change-area catalog at the head is missing";
    expect(await gaps(none)).toEqual([
      ["unavailable", gap],
      ["unavailable", gap],
    ]);
    const wrong = routedChange({
      [CATALOG]: CATALOG_TEXT.replace("category: tooling", "kind: tooling"),
    });
    const [first] = await gaps(wrong);
    expect(first).toEqual([
      "unavailable",
      expect.stringMatching(
        /^the change-area catalog at the head is not valid under the installed rules: orders: \S.* and \d+ more$/,
      ),
    ]);
    const broken = routedChange({ [CATALOG]: "areas: {a: 1, a: 2}\n" });
    expect((await gaps(broken))[0]).toEqual([
      "unavailable",
      expect.stringMatching(
        /^the change-area catalog at the head is not YAML: \S[^\n]+$/,
      ),
    ]);
  });

  it("is unavailable with a catalog whose areas name a profile it does not define", async () => {
    const undefinedProfiles = routedChange({
      [CATALOG]: CATALOG_TEXT.replace(/^profiles:[\s\S]*?(?=areas:)/, ""),
    });
    const gap =
      "the change-area catalog at the head defines no validation profiles";
    expect(await gaps(undefinedProfiles)).toEqual([
      ["unavailable", gap],
      ["unavailable", gap],
    ]);
  });

  it("passes on what the routing code throws, which is no property of the change", async () => {
    const change = routedChange({ "services/orders/main.ts": EDIT });
    const broken = new TypeError("a bug in the routing code");
    const path = {
      toString: () => "x",
      replaceAll: () => {
        throw broken;
      },
    } as unknown as string;
    const reading = withHistory(change, (history) =>
      validationPlanReader.read(
        {
          ...history,
          listFiles: async () => ok([{ path, kind: "file" as const }]),
        } as typeof history,
        caseInput(change),
      ),
    );
    expect(await reading.catch((error: unknown) => error)).toBe(broken);
  });

  it("is unavailable where a rule file is missing or is another one", async () => {
    const [rule] = RULE_FILES;
    const lead = "the routing rules at the head are not the installed ones: ";
    const gone = routedChange({ [rule]: null });
    expect((await gaps(gone))[1]).toEqual([
      "unavailable",
      `${lead}${rule} is missing`,
    ]);
    const edited = routedChange({ [rule]: EDIT, [RULE_FILES[6]]: EDIT });
    expect((await gaps(edited))[0]).toEqual([
      "unavailable",
      `${lead}${rule} differs, and 1 more`,
    ]);
  });

  it("is unavailable where code the rules import is another one", async () => {
    const dependency = "lib/record.ts";
    const change = routedChange({ [dependency]: EDIT });
    expect((await gaps(change))[0]).toEqual([
      "unavailable",
      `the routing rules at the head are not the installed ones: ${dependency} differs`,
    ]);
  });

  it("says why a rule file could not be read, with the first failure as the cause", async () => {
    const change = routedChange({ "services/orders/main.ts": EDIT });
    const failure = {
      code: "unreadable" as const,
      reason: "a file at the head could not be read",
    };
    const rules = await withHistory(change, (history) =>
      sameRules({
        ...history,
        readFiles: async (revision, paths, most) => {
          const read = await history.readFiles(revision, paths, most);
          if (!read.ok) return read;
          return {
            ok: true,
            value: new Map(
              [...read.value].map(([path, file]) => [
                path,
                path === RULE_FILES[0] ? file : { ok: false, failure },
              ]),
            ),
          };
        },
      }),
    );
    expect(rules).toEqual({
      ok: false,
      failure: {
        code: "other-rules",
        reason: `the routing rules at the head are not the installed ones: ${RULE_FILES[1]} is unreadable: ${failure.reason}, and 23 more`,
        cause: failure,
      },
    });
  });

  it("is available for another edition only where both are known to select alike", async () => {
    const [path] = RULE_FILES;
    const edited = routedChange({ [path]: EDIT });
    const digest = (revision: string) =>
      new Bun.CryptoHasher("sha256")
        .update(`${edited.repo.git("show", `${revision}:${path}`)}\n`)
        .digest("hex");
    const then = { path, sha256: digest("HEAD"), why: "the one at the head" };
    const now = { path, sha256: digest("HEAD^"), why: "the installed one" };
    const same = (alike: typeof ALIKE) =>
      withHistory(
        edited,
        async (history) => (await sameRules(history, alike)).ok,
      );
    expect(await same([then, now])).toBe(true);
    expect(await same([then])).toBe(false);
    expect(await same([now])).toBe(false);
    expect(await same(ALIKE)).toBe(false);
  });

  it("is unavailable where a name is not valid UTF-8", async () => {
    const change = routedChange((repo: ScratchRepo) => {
      const blob = repo.git("rev-parse", "HEAD:docs/guide.md");
      const entry = Buffer.concat([
        Buffer.from(`100644 blob ${blob}\tb`),
        Buffer.from([0xff, 0x00]),
      ]);
      gitIn(repo.dir, ["update-index", "-z", "--index-info"], entry);
      // Committed from the index, since no checkout need hold such a name.
      repo.git("commit", "-q", "-m", "odd");
    });
    const { repo } = change;
    const odd = {
      repo,
      base: repo.git("rev-parse", "HEAD~2"),
      head: repo.git("rev-parse", "HEAD~1"),
    };
    const gap = "a changed path is not valid UTF-8";
    expect(await gaps(odd)).toEqual([
      ["unavailable", gap],
      ["unavailable", gap],
    ]);
  });

  it("routes a submodule by its name, and leaves the plan partial where code is a link", async () => {
    const module = routedChange((repo: ScratchRepo) => {
      const id = repo.git("rev-parse", "HEAD");
      repo.git(
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${id},services/ledger/module`,
      );
      repo.git("commit", "-q", "-m", "a submodule");
    });
    const { repo } = module;
    const at = {
      repo,
      base: repo.git("rev-parse", "HEAD~2"),
      head: repo.git("rev-parse", "HEAD~1"),
    };
    expect(await gaps(at)).toEqual([
      ["complete", null],
      ["complete", null],
    ]);
    const linked = routedChange((to: ScratchRepo) => {
      to.git("rm", "-q", "--cached", "services/billing/bill.ts");
      const id = gitIn(
        to.dir,
        ["hash-object", "-w", "--stdin"],
        "../orders/main.ts",
      );
      to.git(
        "update-index",
        "--add",
        "--cacheinfo",
        `120000,${id},services/billing/link.ts`,
      );
      to.git("commit", "-q", "-m", "a link");
    });
    const link = {
      repo: linked.repo,
      base: linked.repo.git("rev-parse", "HEAD~2"),
      head: linked.repo.git("rev-parse", "HEAD~1"),
    };
    expect(await gaps(link)).toEqual([
      ["complete", null],
      [
        "partial",
        "1 code file of the head could not be followed: services/billing/link.ts",
      ],
    ]);
  });

  it("leaves the plan partial where a code file is too large to read", async () => {
    const change = routedChange({
      "services/billing/bill.ts": `export const bill = 1;\n${"// padding\n".repeat(800_000)}`,
    });
    expect(await gaps(change)).toEqual([
      ["complete", null],
      [
        "partial",
        "1 code file of the head could not be followed: services/billing/bill.ts",
      ],
    ]);
  });

  it("is unavailable where the repository holds no routing at all", async () => {
    const repo = scratchRepo();
    const change = { repo, base: repo.commit("one"), head: repo.commit("two") };
    expect((await gaps(change))[0]).toEqual([
      "unavailable",
      `the routing rules at the head are not the installed ones: ${RULE_FILES[0]} is missing, and 24 more`,
    ]);
  });
});
