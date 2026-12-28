// Proving the Jig configuration at a pull request's head commit before a local
// run starts: every repository and tracker the head's `.config/jig.yaml` names
// (alone and merged with the person's layers, with and without the environment's
// overrides) is proven unmanaged, and any
// symlink, submodule, unreadable file or managed target refuses with
// `authority-unverified`.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Admission,
  provenTargets,
  unmanagedProblem,
} from "../../../packages/harness/src/local/admission.ts";
import {
  recordText,
  unmanagedRecordText,
} from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { APP, Estate, records, UNMANAGED } from "./github-estate.ts";

const PULL = { host: "github.com", owner: APP.owner, name: APP.name, pull: 3 };
const MANAGED = "it is managed by a hub";

let estate: Estate;
let scratch: string | undefined;

beforeEach(() => {
  estate = new Estate();
});
afterEach(() => {
  expect(estate.fake.defects).toEqual([]);
  if (scratch !== undefined) {
    rmSync(scratch, { recursive: true, force: true });
    scratch = undefined;
  }
});

/** Registry trees where `APP` and each of `unmanagedIds` hold an explicit
 * unmanaged record, and `managedId` (when given) is managed: GitHub cannot
 * show a repository's transfer history, so a recordless one proves nothing. */
async function registryWith(
  managedId?: number,
  unmanagedIds: readonly number[] = [],
): Promise<Record<string, string>[]> {
  const base = await records(UNMANAGED);
  const last = base.at(-1) ?? {};
  return [
    ...base.slice(0, -1),
    {
      ...last,
      ...Object.fromEntries(
        unmanagedIds.map((id) => [`repos/${id}.json`, unmanagedRecordText()]),
      ),
      ...(managedId === undefined
        ? {}
        : { [`repos/${managedId}.json`]: recordText({}) }),
    },
  ];
}

const admit =
  (env?: Record<string, string>): (() => { ok: true; value: Admission }) =>
  () => ({
    ok: true,
    value: {
      github: estate.github(),
      stated: estate.stated(),
      ...(env === undefined ? {} : { env }),
    },
  });

describe("pull request head configuration", () => {
  test("refuses when the head's issue tracker names a managed repository", async () => {
    estate.repository("managed-issues", 1002);
    estate.registry(await registryWith(1002));
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/managed-issues\n",
    });
    const refused = await unmanagedProblem([PULL], admit());
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-issues"),
    });
    expect(refused?.reason).toContain(MANAGED);
  });

  test("refuses when the head's reflection store names a managed repository", async () => {
    estate.repository("managed-lessons", 1002);
    estate.registry(await registryWith(1002));
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "reflection:\n  store: github\n  github:\n    repository: acme/managed-lessons\n",
    });
    const refused = await unmanagedProblem([PULL], admit());
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-lessons"),
    });
  });

  test("proves an unmanaged repository named by the head configuration and includes it in the proof", async () => {
    estate.repository("issues", 1002);
    estate.registry(await registryWith(undefined, [1002]));
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "issue_tracker:\n  adapter: github\n  github:\n    repository: acme/issues\n",
    });
    const proof = await provenTargets([PULL], admit());
    expect(proof.ok).toBe(true);
    if (proof.ok)
      expect(proof.value.map(({ owner, name }) => `${owner}/${name}`)).toEqual([
        "acme/app",
        "acme/issues",
      ]);
  });

  test("proves the head configuration of a fork pull request", async () => {
    estate.repository("fork", 1002);
    estate.repository("managed-issues", 1003);
    estate.registry(await registryWith(1003, [1002]));
    estate.heads.set(3, "acme/fork");
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "issue_tracker:\n  github:\n    repository: acme/managed-issues\n",
    });
    const refused = await unmanagedProblem([PULL], admit());
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-issues"),
    });
  });

  test.each<[string, string, string]>([
    [
      "another issue tracker",
      "issue_tracker:\n  adapter: linear\n  team: APP\n",
      "is not GitHub Issues",
    ],
    [
      "a project board",
      "issue_tracker:\n  github:\n    project: https://github.com/orgs/Acme/projects/4\n",
      "names a board",
    ],
    ["invalid YAML", "issue_tracker: [\n", "cannot be read"],
    [
      "a user-only field",
      "clones:\n  acme/other: /tmp/other\n",
      "cannot be read",
    ],
  ])("refuses when the head configuration has %s", async (_, yaml, reason) => {
    estate.registry(await records(UNMANAGED));
    estate.headFiles.set(3, { ".config/jig.yaml": yaml });
    const refused = await unmanagedProblem([PULL], admit());
    expect(refused).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining(reason),
    });
  });

  test("refuses when .config or .config/jig.yaml is a symlink, submodule, binary, truncated or case-colliding", async () => {
    estate.registry(await records(UNMANAGED));
    const cases: Record<
      string,
      Record<
        string,
        {
          mode: string;
          text: string;
          binary?: boolean;
          truncated?: boolean;
          submodule?: boolean;
        }
      >
    > = {
      "a symlink at .config": {
        ".config": { mode: "120000", text: "other" },
      },
      "a symlink at .config/jig.yaml": {
        ".config/jig.yaml": { mode: "120000", text: "../evil.yaml" },
      },
      "a submodule at .config": {
        ".config": { mode: "160000", text: "", submodule: true },
      },
      "a submodule at .config/jig.yaml": {
        ".config/jig.yaml": { mode: "160000", text: "", submodule: true },
      },
      "a regular file at .config": {
        ".config": { mode: "100644", text: "not a directory" },
      },
      "a directory at .config/jig.yaml": {
        ".config/jig.yaml/child": { mode: "100644", text: "" },
      },
      "a binary .config/jig.yaml": {
        ".config/jig.yaml": { mode: "100644", text: "x", binary: true },
      },
      "a truncated .config/jig.yaml": {
        ".config/jig.yaml": { mode: "100644", text: "a: 1\n", truncated: true },
      },
      "a case-colliding .CONFIG directory": {
        ".CONFIG/jig.yaml": {
          mode: "100644",
          text: "issue_tracker:\n  adapter: linear\n",
        },
      },
      "a case-colliding .config/JIG.YAML file": {
        ".config/JIG.YAML": {
          mode: "100644",
          text: "issue_tracker:\n  adapter: linear\n",
        },
      },
    };
    for (const [label, files] of Object.entries(cases)) {
      estate.headFiles.set(3, files);
      const refused = await unmanagedProblem([PULL], admit());
      expect(refused, label).toMatchObject({ code: "authority-unverified" });
    }
  });

  test("refuses when the pull request head commit SHA is missing or absent", async () => {
    estate.registry(await records(UNMANAGED));
    estate.headShas.set(3, null);
    expect(await unmanagedProblem([PULL], admit())).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("head commit"),
    });
    estate.headShas.set(3, "f".repeat(40));
    expect(await unmanagedProblem([PULL], admit())).toMatchObject({
      code: "authority-unverified",
      reason: expect.stringContaining("could not be read"),
    });
  });

  test("combines the person's user layer with the pull request head configuration", async () => {
    estate.repository("managed-lessons", 1002);
    estate.registry(await registryWith(1002));
    scratch = mkdtempSync(join(tmpdir(), "pull-config-user-"));
    const jigHome = join(scratch, "jig-home");
    mkdirSync(jigHome);
    writeFileSync(join(jigHome, "jig.yaml"), "reflection:\n  store: github\n");
    // The head only sets reflection.github.repository; the user layer turns the github store on.
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "reflection:\n  github:\n    repository: acme/managed-lessons\n",
    });
    const refused = await unmanagedProblem(
      [PULL],
      admit({ JIG_HOME: jigHome }),
    );
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-lessons"),
    });
  });

  test("refuses when the pull request head removes .config/jig.yaml and unmasks a managed user-layer repository", async () => {
    estate.repository("managed-lessons", 1002);
    estate.registry(await registryWith(1002));
    scratch = mkdtempSync(join(tmpdir(), "pull-config-absent-"));
    const jigHome = join(scratch, "jig-home");
    mkdirSync(jigHome);
    writeFileSync(
      join(jigHome, "jig.yaml"),
      "reflection:\n  store: github\n  github:\n    repository: acme/managed-lessons\n",
    );
    // Head commit has no .config/jig.yaml at all, so the user layer takes effect in its worktree.
    estate.headFiles.set(3, {});
    const refused = await unmanagedProblem(
      [PULL],
      admit({ JIG_HOME: jigHome }),
    );
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-lessons"),
    });
  });

  test("refuses when an environment override tries to mask a managed repository in the head configuration", async () => {
    estate.repository("managed-issues", 1002);
    estate.registry(await registryWith(1002));
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "issue_tracker:\n  github:\n    repository: acme/managed-issues\n",
    });
    const refused = await unmanagedProblem(
      [PULL],
      admit({
        JIG_USER_LAYER: "off",
        JIG__ISSUE_TRACKER__GITHUB__REPOSITORY: "acme/app",
      }),
    );
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-issues"),
    });
  });

  test("refuses when an environment override masks a managed repository the user layer and head configuration name together", async () => {
    estate.repository("managed-lessons", 1002);
    estate.registry(await registryWith(1002));
    scratch = mkdtempSync(join(tmpdir(), "pull-config-masked-"));
    const jigHome = join(scratch, "jig-home");
    mkdirSync(jigHome);
    writeFileSync(join(jigHome, "jig.yaml"), "reflection:\n  store: github\n");
    // Neither file names the target alone, and the variable hides it from the merged layers.
    estate.headFiles.set(3, {
      ".config/jig.yaml":
        "reflection:\n  github:\n    repository: acme/managed-lessons\n",
    });
    const refused = await unmanagedProblem(
      [PULL],
      admit({ JIG_HOME: jigHome, JIG__REFLECTION__STORE: "folder" }),
    );
    expect(refused).toMatchObject({
      code: "authority-unverified",
      managedTarget: true,
      reason: expect.stringContaining("github.com/acme/managed-lessons"),
    });
  });

  test("lets an environment override replace the user layer's own store when the head has no configuration", async () => {
    estate.registry(await records(UNMANAGED));
    scratch = mkdtempSync(join(tmpdir(), "pull-config-override-"));
    const jigHome = join(scratch, "jig-home");
    mkdirSync(jigHome);
    writeFileSync(
      join(jigHome, "jig.yaml"),
      "reflection:\n  store: github\n  github:\n    repository: acme/managed-lessons\n",
    );
    estate.headFiles.set(3, {});
    expect(
      await unmanagedProblem(
        [PULL],
        admit({ JIG_HOME: jigHome, JIG__REFLECTION__STORE: "folder" }),
      ),
    ).toBeUndefined();
  });

  test.each([
    ["JIG_OVERLAY", "custom/jig.yaml"],
    ["JIG_HOME", "custom"],
    // The configuration reader does not trim, so a leading space makes the path relative.
    ["JIG_HOME", " /custom"],
  ])(
    "refuses a relative %s (%j) for a pull request target",
    async (name, value) => {
      estate.registry(await records(UNMANAGED));
      const refused = await unmanagedProblem(
        [PULL],
        admit({ JIG_USER_LAYER: "off", [name]: value }),
      );
      expect(refused).toMatchObject({
        code: "authority-unverified",
        reason: expect.stringContaining(`${name} is a relative path`),
      });
    },
  );

  test("takes a blank JIG_HOME or JIG_OVERLAY as unset for a pull request target", async () => {
    estate.registry(await records(UNMANAGED));
    expect(
      await unmanagedProblem(
        [PULL],
        admit({ JIG_USER_LAYER: "off", JIG_HOME: " ", JIG_OVERLAY: "" }),
      ),
    ).toBeUndefined();
  });
});
