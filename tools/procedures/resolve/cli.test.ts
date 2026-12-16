import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../plugin/shared/guarded-git-spawn.ts";
import {
  CATALOG_REPO,
  CONSUMER_REPO,
  createCatalogFixture,
  createInlineStudyDir,
} from "./test-fixtures.ts";

const CLI = join(import.meta.dir, "cli.ts");

function runCli(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: withoutLeakyGitEnv(),
  });
}

describe("procedures resolve CLI", () => {
  test("resolves a study and previews a pinned catalog package offline", () => {
    const fixture = createCatalogFixture();
    const study = createInlineStudyDir({
      studyYaml: [
        "procedures:",
        "  catalogs:",
        "    engineering:",
        `      repository: ${CATALOG_REPO}`,
        `      revision: "${fixture.revision}"`,
        "  enabled:",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
        "      with:",
        '        paths: ["services/**"]',
        "      overrides:",
        "        budget:",
        "          timeout: 5m",
        "",
      ].join("\n"),
    });

    const resolved = runCli([
      "resolve",
      "--study",
      study.studyFile,
      "--repository",
      CONSUMER_REPO,
      "--catalog",
      `${CATALOG_REPO}=${fixture.repo.gitDir}`,
    ]);
    expectSpawnExit(
      {
        exitCode: resolved.status,
        stdout: resolved.stdout,
        stderr: resolved.stderr,
      },
      0,
      "cli resolve",
    );
    const resolvedJson = JSON.parse(resolved.stdout);
    expect(resolvedJson.instances).toHaveLength(1);
    expect(resolvedJson.instances[0].id).toBe("service-tests");

    const preview = runCli([
      "preview",
      "--catalog-dir",
      fixture.repo.gitDir,
      "--repository",
      CATALOG_REPO,
      "--revision",
      fixture.revision,
      "--name",
      "ci/efficiency",
    ]);
    expectSpawnExit(
      {
        exitCode: preview.status,
        stdout: preview.stdout,
        stderr: preview.stderr,
      },
      0,
      "cli preview",
    );
    const previewJson = JSON.parse(preview.stdout);
    expect(previewJson.kind).toBe("procedure");
    expect(previewJson.descriptive.title).toBe(
      "Find unnecessary full test runs",
    );
    expect(previewJson.evidence.status).toBe("unverified");

    const bad = runCli([
      "preview",
      "--catalog-dir",
      fixture.repo.gitDir,
      "--repository",
      CATALOG_REPO,
      "--revision",
      "main",
      "--name",
      "ci/efficiency",
    ]);
    expectSpawnExit(
      { exitCode: bad.status, stdout: bad.stdout, stderr: bad.stderr },
      1,
      "cli preview floating pin refusal",
    );
    const errJson = JSON.parse(bad.stderr);
    expect(errJson.code).toBe("missing-pin");
  });
});
