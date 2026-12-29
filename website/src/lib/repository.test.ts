import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../../../tools/plugin/artifact.ts";
import {
  fileOf,
  type Installable,
  installableAt,
  linkLands,
  OLDEST,
  pathOf,
  type Repository,
  refOf,
} from "./repository.ts";
import { resolveHref } from "./routes.ts";

const work = mkdtempSync(join(tmpdir(), "installable-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const root = join(work, "repo");
const cache = join(work, "cache");

const write = (files: Record<string, string>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const commit = (message: string): void => {
  git(root, ["add", "-A"]);
  git(root, [
    ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
    ...["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"],
    ...["commit", "-q", "--allow-empty", "-m", message],
  ]);
};

/** v1.1.0 is released, v0.1.0 is older than the site supports, and main is ahead. */
function repository(): void {
  mkdirSync(root);
  git(root, ["init", "-q", "-b", "main"]);
  write({
    "plugin/README.md": "# Plugin\n\n## Install\n\n## Only released\n",
    "modules/README.md": "# M\n",
    "profiles/README.md": "# P\n",
    "plugin/shared/x.ts": "export {};\n",
    "GLOSSARY.md":
      '# G\n\n## Terms\n\n- **Drift** — old.\n- **Gone** — old.\n\n```html\n<a id="example"></a>\n```\n',
  });
  commit("one");
  git(root, ["update-ref", "refs/tags/v0.1.0", "HEAD"]);
  git(root, ["update-ref", "refs/tags/v1.1.0", "HEAD"]);
  rmSync(join(root, "plugin/shared"), { recursive: true });
  write({
    "GLOSSARY.md":
      '# G\n\n## Terms\n\n- **Drift** — new.\n\n```html\n<a id="example"></a>\n```\n',
    "plugin/README.md": "# Plugin\n\n## Install\n\n## Only on main\n",
    "plugin/skills/new/SKILL.md": "# New\n",
  });
  commit("two");
}
repository();

/** Point stable at a channel commit of its own history, as the tooling writes it. */
const carry = (
  version: string,
  source = git(root, ["rev-parse", `v${version}`]).trim(),
): void => {
  const message = `stable: promote v${version}\n\nJig-Channel: stable\nJig-Action: promote\nJig-Version: ${version}\nJig-Source: ${source}`;
  const written = git(root, [
    ...["-c", "user.name=t", "-c", "user.email=t@example.com"],
    ...["commit-tree", "HEAD^{tree}", "-m", message],
  ]);
  git(root, ["update-ref", "refs/remotes/origin/stable", written.trim()]);
};

const at = (asked: string): Installable | undefined =>
  installableAt(root, cache, asked);

test("a build that is asked for no version reads the checkout, wherever stable stands", () => {
  carry("0.1.0");
  for (const asked of [undefined, ""]) {
    const installable = installableAt(root, cache, asked);
    expect(installable).toBeUndefined();
    const repo: Repository = { root, installable };
    expect(fileOf(repo, "plugin/README.md")).toBe(
      join(root, "plugin/README.md"),
    );
    expect(refOf(repo, "plugin/README.md")).toBe("main");
  }
  git(root, ["update-ref", "-d", "refs/remotes/origin/stable"]);
});

test("says what to fetch when the clone has no stable branch or no tag", () => {
  expect(() => at("stable")).toThrow(
    "git fetch origin '+refs/heads/stable:refs/remotes/origin/stable' --tags",
  );
  expect(() => at("v9.9.9")).toThrow("git fetch origin tag v9.9.9");
  expect(() => at("oldest")).toThrow(`git fetch origin tag v${OLDEST}`);
});

test("reads the version stable carries, or the one asked for", () => {
  carry("1.1.0");
  const installable = at("stable");
  expect(installable).toMatchObject({ version: "1.1.0", tag: "v1.1.0" });
  expect(at("1.1.0")).toEqual(installable);
});

test("refuses a tag stable was not built from, and a name that is no version", () => {
  carry("1.1.0", "a".repeat(40));
  expect(() => at("stable")).toThrow("git fetch --force origin tag v1.1.0");
  carry("1.1.0");
  expect(() => at("v1.1.0~1")).toThrow(
    "is not stable, oldest or a version such as v1.2.3",
  );
});

test("refuses a version older than the site supports, on stable or by name", () => {
  carry("0.1.0");
  for (const asked of ["stable", "v0.1.0"])
    expect(() => at(asked)).toThrow(
      `The site cannot describe v0.1.0: the oldest version it supports is v${OLDEST}`,
    );
});

test("reads what a version ships from the version, and the rest from the checkout", () => {
  const repo: Repository = {
    root,
    installable: at("v1.1.0"),
  };
  const guide = fileOf(repo, "plugin/README.md");
  expect(guide).toStartWith(cache);
  expect(pathOf(repo, guide)).toBe("plugin/README.md");
  expect(refOf(repo, "plugin/README.md")).toBe("v1.1.0");
  expect(fileOf(repo, "GLOSSARY.md")).toBe(join(root, "GLOSSARY.md"));
  expect(refOf(repo, "GLOSSARY.md")).toBe("main");
});

test("a link into the other version opens the site's page only where that has the target", () => {
  const repo: Repository = {
    root,
    installable: at("v1.1.0"),
  };
  const lands = linkLands(repo);
  const land = (href: string, from: string) =>
    resolveHref(href, from, { ref: refOf(repo, from), lands });
  const github = "https://github.com/jig-harness/jig/blob";
  expect(land("plugin/README.md#install", "FACTORY.md")).toBe(
    "/adopt/plugin/#install",
  );
  expect(land("plugin/README.md#only-on-main", "FACTORY.md")).toBe(
    `${github}/main/plugin/README.md#only-on-main`,
  );
  expect(land("plugin/skills/new/SKILL.md", "FACTORY.md")).toBe(
    `${github}/main/plugin/skills/new/SKILL.md`,
  );
  expect(land("../GLOSSARY.md#drift", "plugin/README.md")).toBe(
    "/glossary/#drift",
  );
  expect(land("../GLOSSARY.md#gone", "plugin/README.md")).toBe(
    `${github}/v1.1.0/GLOSSARY.md#gone`,
  );
  // An id in an example is not a place on the page.
  expect(land("../GLOSSARY.md#example", "plugin/README.md")).toBe(
    `${github}/v1.1.0/GLOSSARY.md#example`,
  );
  expect(land("shared/x.ts", "plugin/README.md")).toBe(
    `${github}/v1.1.0/plugin/shared/x.ts`,
  );
  expect(land(`${github}/main/plugin/README.md#install`, "FACTORY.md")).toBe(
    "/adopt/plugin/#install",
  );
});
