// Which change asks for a new version of which product. The cases share one
// clone, and each commits its change on top of the same first commit, so none
// sees another's.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  PartName,
  ReleaseManifest,
} from "../../../packages/harness/src/manifest.ts";
import { loadChangelogConfig } from "../../../plugin/shared/changelog/config.ts";
import { matchesProductReleasePaths } from "../../../plugin/shared/changelog/products.ts";
import { git } from "../../plugin/artifact.ts";
import {
  changedProducts,
  commitTree,
  inputsOf,
  PRODUCT_NAMES,
  PRODUCTS,
  type ProductName,
  unlistedInputs,
} from "./inputs.ts";
import { sampleList, withHub } from "./list-fixture.ts";
import { PlanError, planRelease, THIS_BUN, type Versions } from "./plan.ts";
import { copiedRepository } from "./repo-fixture.ts";

let repo: ReturnType<typeof copiedRepository>;
let first: string;
let released: ReleaseManifest;

/** The earlier release: every part built from the first commit with this Bun. */
function builtFrom(commit: string): ReleaseManifest {
  const list = withHub(sampleList());
  return {
    ...list,
    parts: Object.fromEntries(
      Object.entries(list.parts).map(([name, part]) => [
        name,
        { ...part, commit, bun: THIS_BUN },
      ]),
    ) as unknown as ReleaseManifest["parts"],
  };
}

beforeAll(() => {
  repo = copiedRepository();
  first = git(repo.root, ["rev-parse", "HEAD"]).trim();
  released = builtFrom(first);
});
afterAll(() => repo.remove());

const textOf = (path: string): string =>
  readFileSync(join(repo.root, path), "utf8");

/** A commit on the first one with these changes. */
function changed(files: Readonly<Record<string, (text: string) => string>>) {
  git(repo.root, ["checkout", "-q", "-f", "--detach", first]);
  return repo.commit(
    Object.fromEntries(
      Object.entries(files).map(([path, edit]) => [path, edit(textOf(path))]),
    ),
  );
}
const commented = (text: string): string => `${text}\n// one more line\n`;
const NEXT: Versions = {
  plugin: "0.500.1",
  harness: "0.500.1",
  hub: "0.500.1",
};

const plan = (commit: string, given: Versions, bun = THIS_BUN) =>
  planRelease(repo.root, commitTree(repo.root, commit), given, released, bun);

/** The products that refuse a release without a version of theirs, and the parts built again. */
function asked(commit: string, bun = THIS_BUN) {
  const products = (["plugin", "harness", "hub"] as const).filter((product) => {
    const { [product]: _, ...others } = NEXT;
    try {
      plan(commit, others, bun);
      return false;
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      expect(error.message).toContain(`the ${product} needs a version above`);
      return true;
    }
  });
  const given = Object.fromEntries(
    products.map((product) => [product, NEXT[product]]),
  );
  return { products, built: plan(commit, given, bun).built };
}

const EVERY: readonly PartName[] = Object.values(PRODUCTS).flat();
const without = (...left: readonly PartName[]): PartName[] =>
  EVERY.filter((part) => !left.includes(part));

describe("a change asks for a version of exactly what holds it", () => {
  test("nothing changed: nothing is asked, and every part is named again as it was", () => {
    expect(asked(first)).toEqual({ products: [], built: [] });
    expect(plan(first, {})).toEqual({
      built: [],
      kept: released.parts,
      versions: { plugin: "0.500.0", harness: "0.500.0", hub: "0.500.0" },
    });
  });

  test.each<[string, string, string[], PartName[]]>([
    [
      "the dispatcher alone",
      "packages/dispatcher/src/main.ts",
      ["harness"],
      ["dispatcher"],
    ],
    ["jig alone", "packages/harness/src/main.ts", ["harness"], ["jig"]],
    ["the hub alone", "packages/hub/src/main.ts", ["hub"], ["hub"]],
    ["the front alone", "packages/front/src/main.ts", ["hub"], ["front"]],
    [
      "the dashboard's service worker",
      "packages/app/src/sw.ts",
      ["hub"],
      ["dashboard"],
    ],
    [
      "the integration runtime",
      "packages/integration/src/main.ts",
      ["hub"],
      ["integration"],
    ],
    [
      "a file of the plugin that the programs bundle too",
      "plugin/shared/outcome.ts",
      ["plugin", "harness", "hub"],
      ["plugin", "jig", "dispatcher", "hub"],
    ],
    [
      "the maker of the archives, which `jig` unpacks them with",
      "packages/harness/src/archive.ts",
      ["plugin", "harness", "hub"],
      without(),
    ],
    [
      "the builder of the packages",
      "tools/packages/build-package.ts",
      ["harness", "hub"],
      without("plugin"),
    ],
    [
      "the compiler of jig",
      "tools/packages/harness/compile.ts",
      ["harness"],
      ["jig"],
    ],
    [
      "what writes the version into the plugin",
      "tools/packages/release/plugin.ts",
      ["plugin"],
      ["plugin"],
    ],
    [
      "the compiler options of the repository's shared code",
      "tsconfig.json",
      ["harness", "hub"],
      ["jig", "dispatcher", "hub"],
    ],
    [
      "the compiler options of a package that others bundle",
      "packages/protocol/tsconfig.json",
      ["harness", "hub"],
      without("plugin"),
    ],
    [
      "the compiler options that every package extends",
      "packages/tsconfig.base.json",
      ["harness", "hub"],
      without("plugin"),
    ],
  ])("%s", (_name, path, products, built) => {
    const now = asked(changed({ [path]: commented }));
    expect(now.products).toEqual(products as typeof now.products);
    expect([...now.built]).toEqual(built);
  });

  test("compiler options that stand nearer to a bundled file than before", () => {
    const now = repo.commit.bind(repo);
    git(repo.root, ["checkout", "-q", "-f", "--detach", first]);
    const nearer = now({
      "plugin/shared/tsconfig.json": '{ "extends": "../../tsconfig.json" }\n',
    });
    expect(asked(nearer).products).toEqual(["plugin", "harness", "hub"]);
    // It stands on the other one, so that one still counts.
    expect([
      ...inputsOf(commitTree(repo.root, nearer), "dispatcher").keys(),
    ]).toEqual(
      expect.arrayContaining(["plugin/shared/tsconfig.json", "tsconfig.json"]),
    );
  });

  test("compiler options that extend what the repository does not hold are refused, not passed over", () => {
    const path = "packages/protocol/tsconfig.json";
    const commit = changed({
      [path]: (text) => text.replace("../tsconfig.base.json", "@some/options"),
    });
    expect(() => inputsOf(commitTree(repo.root, commit), "front")).toThrow(
      `${path} extends @some/options, which is no file here`,
    );
  });

  test("a skill's text", () => {
    const commit = changed({
      "plugin/skills/explain/SKILL.md": (text) => `${text}\nOne more line.\n`,
    });
    expect(asked(commit)).toEqual({ products: ["plugin"], built: ["plugin"] });
  });

  test("a locked dependency asks for what bundles it", () => {
    const commit = changed({
      "bun.lock": (text) =>
        text.replace(/("react": \["react@)[^"]+/, "$199.0.0"),
    });
    expect(asked(commit)).toEqual({ products: ["hub"], built: ["dashboard"] });
  });

  test("tests and documents ask for nothing, in any folder", () => {
    const commit = changed({
      "README.md": (text) => `${text}\nMore.\n`,
      "design/releases.md": (text) => `${text}\nMore.\n`,
      "plugin/README.md": (text) => `${text}\nMore.\n`,
      "packages/README.md": (text) => `${text}\nMore.\n`,
      "plugin/shared/__tests__/plugin-version.test.ts": commented,
      "tools/packages/harness/install.test.ts": commented,
      "tools/packages/release/repo-fixture.ts": commented,
    });
    expect(asked(commit)).toEqual({ products: [], built: [] });
    expect(
      changedProducts(
        commitTree(repo.root, first),
        commitTree(repo.root, commit),
      ).size,
    ).toBe(0);
  });

  test.each([
    ["version", { ...THIS_BUN, version: "1.99.0" }],
    ["build of the same version", { ...THIS_BUN, revision: "f".repeat(40) }],
  ])(
    "another Bun %s asks for all but the plugin, which it does not build",
    (_name, bun) => {
      expect(asked(first, bun)).toEqual({
        products: ["harness", "hub"],
        built: without("plugin"),
      });
    },
  );

  test("the Bun that the repository pins is part of what two commits are compared by", () => {
    const commit = changed({
      "mise.toml": (text) => text.replace(/^bun = .*$/m, 'bun = "1.99.0"'),
    });
    const now = changedProducts(
      commitTree(repo.root, first),
      commitTree(repo.root, commit),
    );
    expect([...now]).toEqual([
      ["harness", ["bun"]],
      ["hub", ["bun"]],
    ]);
  });

  test("the change is named", () => {
    const commit = changed({ "packages/dispatcher/src/main.ts": commented });
    expect(() => plan(commit, {})).toThrow(
      "the harness needs a version above 0.500.0: packages/dispatcher/src/main.ts changed",
    );
  });
});

describe("a version", () => {
  const firstPlan = (given: Versions) =>
    planRelease(repo.root, commitTree(repo.root, first), given, undefined);

  test("is needed for the plugin and the harness in the first release, and the hub may come later", () => {
    expect(() => firstPlan({ plugin: "0.500.0" })).toThrow(
      "the harness's first release needs a version",
    );
    expect(() => firstPlan({ harness: "0.500.0" })).toThrow(
      "the plugin's first release needs a version",
    );
    expect(firstPlan({ plugin: "0.500.0", harness: "0.500.0" }).built).toEqual([
      "plugin",
      "jig",
      "dispatcher",
    ]);
  });

  test.each([
    ["0.500.0", "is not above 0.500.0"],
    ["0.499.9", "is not above 0.500.0"],
    ["0.0.0-dev.gabc", "is a build from a checkout, and 0.500.0 is released"],
  ])("%s does not follow 0.500.0", (version, reason) => {
    expect(() => plan(first, { harness: version })).toThrow(reason);
  });

  test("given without a change builds all of its product again, so its parts say it", () => {
    const { built, kept, versions } = plan(first, { harness: "0.500.1" });
    expect(built).toEqual(["jig", "dispatcher"]);
    expect(Object.keys(kept)).toEqual(without("jig", "dispatcher"));
    expect(versions.harness).toBe("0.500.1");
  });

  test.each(["product", "part"])(
    "never follows a %s built from a checkout, which would keep saying so",
    (what) => {
      const version = "0.0.0-dev.gabc";
      const before: ReleaseManifest =
        what === "product"
          ? {
              ...released,
              products: { ...released.products, harness: { version } },
            }
          : {
              ...released,
              parts: {
                ...released.parts,
                jig: { ...released.parts.jig, version },
              },
            };
      expect(() =>
        planRelease(repo.root, commitTree(repo.root, first), NEXT, before),
      ).toThrow("comes after a published one");
    },
  );
});

test("a bundle's file that no input names is found", () => {
  const inputs = inputsOf(commitTree(repo.root, first), "front");
  expect(
    unlistedInputs(inputs, [
      "packages/front/src/main.ts",
      "node_modules/react/index.js",
      "packages/protocol/generated/schemas.ts",
      "packages/front/src/unknown.ts",
    ]),
  ).toEqual(["packages/front/src/unknown.ts"]);
});

test("the changelog check asks for a note of each product a file goes into", () => {
  const root = join(import.meta.dir, "../../..");
  const configured = loadChangelogConfig(root)?.products ?? [];
  const tree = commitTree(repo.root, first);
  const missed = PRODUCT_NAMES.flatMap((name) => {
    const product = configured.find((each) => each.name === name);
    if (product === undefined) return [`${name} is no configured product`];
    return [
      ...new Set(
        PRODUCTS[name].flatMap((part) => [...inputsOf(tree, part).keys()]),
      ),
    ]
      .filter((input) => tree.blobs.has(input))
      .filter((input) => !matchesProductReleasePaths(input, product))
      .map((input) => `${name}: ${input}`);
  });
  // Each belongs in changelog.products.<product>.release_paths in .config/jig.yaml.
  expect(missed.sort()).toEqual([]);
});

test("the changelog check asks for no note of a test or a document, and of nothing else that the plugin does not hold", () => {
  const configured =
    loadChangelogConfig(join(import.meta.dir, "../../.."))?.products ?? [];
  const tree = commitTree(repo.root, first);
  const surplus = configured.map((product) => {
    const inputs = new Set(
      PRODUCTS[product.name as ProductName].flatMap((part) => [
        ...inputsOf(tree, part).keys(),
      ]),
    );
    return [...tree.blobs.keys()].filter(
      (path) =>
        matchesProductReleasePaths(path, product) &&
        !inputs.has(path) &&
        // A program's paths are folders, so they also hold a few modules that
        // no bundle reaches. Such a version is built anew as a whole.
        (product.name === "plugin" || /\.(?:md|test\.tsx?)$/.test(path)),
    );
  });
  expect(surplus.flat()).toEqual([]);
});
