import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "../canonical.ts";
import { testHost } from "../test-host.ts";
import {
  compareUpgrade,
  resolveCatalogProcedure,
  resolveStudyProcedures,
  toProcedureInstance,
} from "./resolve.ts";
import {
  CATALOG_REPO,
  CHECK_HELPER_SOURCE,
  CHECK_PROGRAM_SOURCE,
  CONSUMER_REPO,
  createCatalogFixture,
  createInlineStudyDir,
  JUDGE_PROMPT_SOURCE,
} from "./test-fixtures.ts";

const allowCatalogSource = {
  authorizeSource: () => ({ allowed: true as const }),
};

describe("resolveStudyProcedures and resolveCatalogProcedure", () => {
  test("equivalent inline and pinned examples produce identical executable settings with distinct origins", async () => {
    const fixture = createCatalogFixture({
      access: ["snapshot.read", "judge.send"],
    });
    const host = testHost();
    try {
      host.grant((doc) => {
        const repo = doc.repositories[CONSUMER_REPO];
        if (!repo) throw new Error("missing test repo grant");
        repo.instances["inline-tests"] = {
          access: ["snapshot.read", "judge.send"],
          profile: "investigator",
          destination: "local",
        };
      });

      const studyYaml = [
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
        "    - id: inline-tests",
        "      definition:",
        "        version: 1",
        "        name: ci/efficiency",
        "        requires: {procedure_api: 1}",
        "        triggers: [manual]",
        '        selection: {source: changes, paths: ["services/**"]}',
        "        context: [changed_paths, test_ownership, validation_plan, workflow_scope]",
        "        check: {program: check.ts, runtime: bun}",
        "        agent: {profile: investigator, instructions: judge.md}",
        "        access: [snapshot.read, judge.send]",
        "        budget: {timeout: 5m}",
        "        outputs: [local]",
        "        outcomes: {metric: runner_minutes_per_merge}",
        "",
      ].join("\n");

      const study = createInlineStudyDir({
        studyYaml,
        files: {
          "check.ts": CHECK_PROGRAM_SOURCE,
          "helper.ts": CHECK_HELPER_SOURCE,
          "judge.md": JUDGE_PROMPT_SOURCE,
        },
      });

      const resolved = await resolveStudyProcedures({
        repository: CONSUMER_REPO,
        studyFile: study.studyFile,
        catalogs: [{ repository: CATALOG_REPO, gitDir: fixture.repo.gitDir }],
        policy: {
          grants: host.sources,
          runnerConfined: true,
          sourceAuthorization: allowCatalogSource,
        },
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;

      const [pinned, inline] = resolved.value;
      expect(pinned).toBeDefined();
      expect(inline).toBeDefined();
      if (!pinned || !inline) return;

      // Identical canonical executable settings and executable input digests.
      expect(inline.requested.executableSettings).toEqual(
        pinned.requested.executableSettings,
      );
      expect(inline.requested.settingsDigest).toBe(
        pinned.requested.settingsDigest,
      );
      expect(inline.requested.executableInputsDigest).toBe(
        pinned.requested.executableInputsDigest,
      );

      // Distinct provenance and origins.
      expect(pinned.provenance.origin).toBe("catalog");
      expect(pinned.provenance.alias).toBe("engineering");
      expect(pinned.provenance.revision).toBe(fixture.revision);
      expect(inline.provenance.origin).toBe("inline");
      expect(inline.provenance.alias).toBeNull();
      expect(inline.provenance.revision).toBeNull();
      expect(inline.provenance.sourceDigest).not.toBe(
        pinned.provenance.sourceDigest,
      );

      // Every consumed asset is recorded with its exact SHA-256 digest.
      const pinnedPaths = pinned.provenance.assets.map((asset) => asset.path);
      expect(pinnedPaths).toContain("catalog.yaml");
      expect(pinnedPaths).toContain("ci/efficiency/procedure.yaml");
      expect(pinnedPaths).toContain("check.ts");
      expect(pinnedPaths).toContain("helper.ts");
      expect(pinnedPaths).toContain("judge.md");
      expect(pinnedPaths).toContain("README.md");
      expect(pinnedPaths).toContain("examples/report.md");

      const promptAsset = inline.provenance.assets.find(
        (a) => a.path === "judge.md",
      );
      expect(promptAsset?.sha256).toBe(sha256(JUDGE_PROMPT_SOURCE));

      // Authorized capabilities convert cleanly to a ProcedureInstance.
      expect(pinned.capabilities.authorized).toBe(true);
      const instance = toProcedureInstance(pinned);
      expect(instance.ok).toBe(true);
      if (instance.ok) {
        expect(instance.value.program.map((f) => f.path)).toEqual([
          "check.ts",
          "helper.ts",
        ]);
        expect(instance.value.instructions.path).toBe("judge.md");
      }
    } finally {
      host.cleanup();
    }
  });

  test("changing only the inline prompt file changes inline identity and executable inputs digest", async () => {
    const studyYaml = [
      "procedures:",
      "  enabled:",
      "    - id: machine-defaults",
      "      definition:",
      "        version: 1",
      "        name: docs/defaults",
      "        requires: {procedure_api: 1}",
      "        triggers: [manual]",
      '        selection: {source: changes, paths: ["plugin/**"]}',
      "        context: [changed_paths, configuration_reference, setting_behavior]",
      "        check: {program: defaults.ts, runtime: bun}",
      "        agent: {profile: investigator, instructions: defaults.md}",
      "        access: [snapshot.read]",
      "        budget: {timeout: 5m}",
      "        outputs: [local]",
      "        outcomes: {metric: claim_matches_behavior}",
      "",
    ].join("\n");

    const study = createInlineStudyDir({
      studyYaml,
      files: {
        "defaults.ts": "export const ok = true;\n",
        "defaults.md": "# Version A\n",
      },
    });

    const first = await resolveStudyProcedures({
      repository: CONSUMER_REPO,
      studyFile: study.studyFile,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    writeFileSync(join(study.dir, "defaults.md"), "# Version B\n");
    const second = await resolveStudyProcedures({
      repository: CONSUMER_REPO,
      studyFile: study.studyFile,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const a = first.value[0];
    const b = second.value[0];
    expect(a && b).toBeTruthy();
    if (!a || !b) return;
    expect(a.requested.settingsDigest).toBe(b.requested.settingsDigest);
    expect(a.requested.executableInputsDigest).not.toBe(
      b.requested.executableInputsDigest,
    );
    expect(a.provenance.sourceDigest).not.toBe(b.provenance.sourceDigest);
  });

  test("isolates multiple instances of the same procedure and retains traceable upgrade history", async () => {
    const fixture = createCatalogFixture();
    const studyYaml = [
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
      "          timeout: 4m",
      "    - id: website-tests",
      "      uses: engineering/ci/efficiency",
      "      with:",
      '        paths: ["website/**"]',
      "      overrides:",
      "        budget:",
      "          timeout: 2m",
      "",
    ].join("\n");
    const study = createInlineStudyDir({ studyYaml });

    const resolved = await resolveStudyProcedures({
      repository: CONSUMER_REPO,
      studyFile: study.studyFile,
      catalogs: [{ repository: CATALOG_REPO, gitDir: fixture.repo.gitDir }],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const [svc, web] = resolved.value;
    expect(svc && web).toBeTruthy();
    if (!svc || !web) return;
    expect(svc.id).toBe("service-tests");
    expect(web.id).toBe("website-tests");
    expect(svc.requested.executableSettings.selection.paths).toEqual([
      "services/**",
    ]);
    expect(web.requested.executableSettings.selection.paths).toEqual([
      "website/**",
    ]);
    expect(svc.requested.executableSettings.budget.timeoutMs).toBe(240_000);
    expect(web.requested.executableSettings.budget.timeoutMs).toBe(120_000);
    expect(svc.requested.settingsDigest).not.toBe(web.requested.settingsDigest);

    // Upgrade the pinned catalog to a new commit modifying check.ts and adding judge.send.
    fixture.repo.write(
      "ci/efficiency/check.ts",
      `${CHECK_PROGRAM_SOURCE}// v2 check logic\n`,
    );
    fixture.repo.write(
      "ci/efficiency/procedure.yaml",
      [
        "version: 1",
        "name: ci/efficiency",
        "requires: {procedure_api: 1}",
        "parameters:",
        "  paths: {type: paths, required: true}",
        "overridable: [budget.timeout]",
        "triggers: [manual]",
        "selection: {source: changes, paths_from: paths}",
        "context: [changed_paths, test_ownership, validation_plan, workflow_scope]",
        "check: {program: check.ts, runtime: bun}",
        "agent: {profile: investigator, instructions: judge.md}",
        "access: [snapshot.read, judge.send]",
        "budget: {timeout: 10m}",
        "outputs: [local]",
        "outcomes: {metric: runner_minutes_per_merge}",
        "discovery:",
        "  version: 1",
        "  title: Find unnecessary full test runs",
        "  summary: Identify changes that would select every test because no area owns them.",
        "  topics: [testing]",
        "  docs: README.md",
        "  example: examples/report.md",
        "",
      ].join("\n"),
    );
    const rev2 = fixture.repo.commit("upgrade check and request judge.send");

    const upgraded = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: rev2,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "4m" } },
    });
    expect(upgraded.ok).toBe(true);
    if (!upgraded.ok) return;

    const diff = compareUpgrade(svc, upgraded.value);
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;
    expect(diff.value.instanceId).toBe("service-tests");
    expect(diff.value.from.revision).toBe(fixture.revision);
    expect(diff.value.to.revision).toBe(rev2);
    expect(diff.value.executableInputsChanged).toBe(true);
    expect(diff.value.discoveryOnlyChange).toBe(false);
    expect(diff.value.capabilityChanges.addedAccess).toEqual(["judge.send"]);
    expect(diff.value.requiresReapproval).toBe(true);
    expect(diff.value.scopeOrMeaningChanged).toBe(true);
    expect(
      diff.value.changedAssets.some(
        (a) => a.path === "check.ts" && a.change === "modified",
      ),
    ).toBe(true);
  });

  test("rejects undeclared overrides, null removals, invalid parameter types and ceiling relaxations", async () => {
    const fixture = createCatalogFixture();

    const undeclared = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { outputs: ["remote"] },
    });
    expect(undeclared.ok).toBe(false);
    if (!undeclared.ok)
      expect(undeclared.failure.code).toBe("undeclared-override");

    const nullRemoval = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: null } },
    });
    expect(nullRemoval.ok).toBe(false);
    if (!nullRemoval.ok)
      expect(nullRemoval.failure.code).toBe("undeclared-override");

    const badParamType = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: "not-a-list" },
      overrides: { budget: { timeout: "5m" } },
    });
    expect(badParamType.ok).toBe(false);
    if (!badParamType.ok)
      expect(badParamType.failure.code).toBe("invalid-type");

    const pathEscapeParam = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["../secrets/**"] },
      overrides: { budget: { timeout: "5m" } },
    });
    expect(pathEscapeParam.ok).toBe(false);
    if (!pathEscapeParam.ok)
      expect(pathEscapeParam.failure.code).toBe("path-escape");

    const relaxedCeiling = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "15m" } },
    });
    expect(relaxedCeiling.ok).toBe(false);
    if (!relaxedCeiling.ok)
      expect(relaxedCeiling.failure.code).toBe("unauthorized");
  });

  test("checks host source authorization before reading and blocks execution when host grants are missing or revoked", async () => {
    const fixture = createCatalogFixture({
      access: ["snapshot.read", "judge.send"],
    });
    const deniedSource = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "5m" } },
      policy: {
        sourceAuthorization: {
          authorizeSource: () => ({
            allowed: false,
            reason: "source pin was withdrawn by host policy",
          }),
        },
      },
    });
    expect(deniedSource.ok).toBe(false);
    if (!deniedSource.ok)
      expect(deniedSource.failure.code).toBe("unauthorized");

    // Without host grants, resolution keeps requested settings and effective capabilities distinct,
    // marks capabilities.authorized = false, and refuses conversion to an executable ProcedureInstance.
    const ungranted = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "5m" } },
    });
    expect(ungranted.ok).toBe(true);
    if (!ungranted.ok) return;
    expect(ungranted.value.capabilities.requested.access).toEqual([
      "judge.send",
      "snapshot.read",
    ]);
    expect(ungranted.value.capabilities.granted.access).toEqual([]);
    expect(ungranted.value.capabilities.authorized).toBe(false);
    const execAttempt = toProcedureInstance(ungranted.value);
    expect(execAttempt.ok).toBe(false);
    if (!execAttempt.ok) expect(execAttempt.failure.code).toBe("unauthorized");
  });

  test("replaces overridable lists in full, validates all typed parameters and catches staged tampering", async () => {
    const host = testHost();
    try {
      host.grant((doc) => {
        const repo = doc.repositories[CONSUMER_REPO];
        if (!repo) throw new Error("missing repo grant");
        repo.instances["typed-check"] = {
          access: ["snapshot.read", "judge.send"],
          profile: "investigator",
          destination: "local",
        };
      });

      const study = createInlineStudyDir({
        studyYaml: [
          "procedures:",
          "  enabled:",
          "    - id: typed-check",
          "      definition:",
          "        version: 1",
          "        name: docs/typed-example",
          "        requires: {procedure_api: 1}",
          "        parameters:",
          "          mode: {type: string, enum: [strict, relaxed], default: strict}",
          "          max_files: {type: integer, min: 1, max: 100, required: true}",
          "          ratio: {type: number, min: 0, max: 1, default: 0.5}",
          "          include_docs: {type: boolean, default: true}",
          "          window: {type: duration, min: 10s, max: 10m, default: 2m}",
          "        overridable: [selection.paths]",
          "        triggers: [manual]",
          '        selection: {source: changes, paths: ["a/**", "b/**"]}',
          "        context: [changed_paths]",
          "        check: {program: check.ts, runtime: bun}",
          "        agent: {profile: investigator, instructions: judge.md}",
          "        access: [snapshot.read, judge.send]",
          "        budget: {timeout: 5m}",
          "        outputs: [local]",
          "        outcomes: {metric: claim_matches_behavior}",
          "      with:",
          "        max_files: 25",
          "      overrides:",
          "        selection:",
          '          paths: ["only-c/**"]',
          "",
        ].join("\n"),
        files: {
          "check.ts": CHECK_PROGRAM_SOURCE,
          "helper.ts": CHECK_HELPER_SOURCE,
          "judge.md": JUDGE_PROMPT_SOURCE,
        },
      });

      const resolved = await resolveStudyProcedures({
        repository: CONSUMER_REPO,
        studyFile: study.studyFile,
        policy: {
          grants: host.sources,
          runnerConfined: true,
          sourceAuthorization: allowCatalogSource,
        },
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const inst = resolved.value[0];
      expect(inst).toBeDefined();
      if (!inst) return;
      // List override replaces in full rather than merging.
      expect(inst.requested.executableSettings.selection.paths).toEqual([
        "only-c/**",
      ]);
      expect(inst.requested.executableSettings.parameters).toEqual({
        mode: "strict",
        max_files: 25,
        ratio: 0.5,
        include_docs: true,
        window: "2m",
      });

      // Mutating staged bytes after resolution is caught as tampered before execution.
      inst.executableAssets.program[0].bytes[0] =
        (inst.executableAssets.program[0].bytes[0] ?? 0) ^ 0xff;
      const tamperedExec = toProcedureInstance(inst);
      expect(tamperedExec.ok).toBe(false);
      if (!tamperedExec.ok) expect(tamperedExec.failure.code).toBe("tampered");
    } finally {
      host.cleanup();
    }
  });

  test("enforces host profile match, fails closed without verified confinement, applies policy ceilings and rejects dotted overrides", async () => {
    const fixture = createCatalogFixture({
      access: ["snapshot.read", "judge.send"],
    });
    const host = testHost();
    try {
      // 1. Omitting runnerConfined fails closed (authorized: false).
      const unconfined = await resolveCatalogProcedure({
        repository: CONSUMER_REPO,
        instanceId: "service-tests",
        alias: "engineering",
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        with: { paths: ["services/**"] },
        overrides: { budget: { timeout: "5m" } },
        policy: {
          grants: host.sources,
          sourceAuthorization: allowCatalogSource,
        },
      });
      expect(unconfined.ok).toBe(true);
      if (!unconfined.ok) return;
      expect(unconfined.value.capabilities.authorized).toBe(false);
      expect(unconfined.value.capabilities.missing).toContain(
        "runner:confinement",
      );

      // 2. Host ceiling tightening applies even to omitted procedure budget fields.
      const tightened = await resolveCatalogProcedure({
        repository: CONSUMER_REPO,
        instanceId: "service-tests",
        alias: "engineering",
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        with: { paths: ["services/**"] },
        overrides: { budget: { timeout: "5m" } },
        policy: {
          grants: host.sources,
          runnerConfined: true,
          ceilings: { inputTokens: 4_000 },
          sourceAuthorization: allowCatalogSource,
        },
      });
      expect(tightened.ok).toBe(true);
      if (!tightened.ok) return;
      expect(tightened.value.capabilities.authorized).toBe(true);
      expect(tightened.value.capabilities.granted.limits?.inputTokens).toBe(
        4_000,
      );
      const execInst = toProcedureInstance(tightened.value);
      expect(execInst.ok).toBe(true);
      if (execInst.ok) {
        expect(execInst.value.limits.inputTokens).toBe(4_000);
      }

      // 3. Mismatched host profile denies authorization.
      host.grant((doc) => {
        doc.profiles.auditor = {
          account: "judge",
          model: "example-model-1",
          effort: "low",
          destination: "127.0.0.1",
        };
        const repo = doc.repositories[CONSUMER_REPO];
        if (!repo) throw new Error("missing repo");
        const instGrant = repo.instances["service-tests"];
        if (!instGrant) throw new Error("missing instance");
        instGrant.profile = "auditor";
      });
      const wrongProfile = await resolveCatalogProcedure({
        repository: CONSUMER_REPO,
        instanceId: "service-tests",
        alias: "engineering",
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        with: { paths: ["services/**"] },
        overrides: { budget: { timeout: "5m" } },
        policy: {
          grants: host.sources,
          runnerConfined: true,
          sourceAuthorization: allowCatalogSource,
        },
      });
      expect(wrongProfile.ok).toBe(true);
      if (!wrongProfile.ok) return;
      expect(wrongProfile.value.capabilities.authorized).toBe(false);
      expect(wrongProfile.value.capabilities.missing).toContain(
        "profile:investigator",
      );

      // 4. Dotted keys in overrides are refused.
      const dotted = await resolveCatalogProcedure({
        repository: CONSUMER_REPO,
        instanceId: "service-tests",
        alias: "engineering",
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        with: { paths: ["services/**"] },
        overrides: { "budget.timeout": "4m" },
      });
      expect(dotted.ok).toBe(false);
      if (!dotted.ok) expect(dotted.failure.code).toBe("undeclared-override");

      // 5. Switching origin (inline -> catalog) with identical settings is not a discovery-only change.
      const inlineFix = createInlineStudyDir({
        studyYaml: [
          "procedures:",
          "  enabled:",
          "    - id: service-tests",
          "      definition:",
          "        version: 1",
          "        name: ci/efficiency",
          "        requires: {procedure_api: 1}",
          "        triggers: [manual]",
          '        selection: {source: changes, paths: ["services/**"]}',
          "        context: [changed_paths, test_ownership, validation_plan, workflow_scope]",
          "        check: {program: check.ts, runtime: bun}",
          "        agent: {profile: investigator, instructions: judge.md}",
          "        access: [snapshot.read, judge.send]",
          "        budget: {timeout: 5m}",
          "        outputs: [local]",
          "        outcomes: {metric: runner_minutes_per_merge}",
          "",
        ].join("\n"),
        files: {
          "check.ts": CHECK_PROGRAM_SOURCE,
          "helper.ts": CHECK_HELPER_SOURCE,
          "judge.md": JUDGE_PROMPT_SOURCE,
        },
      });
      const inlineRes = await resolveStudyProcedures({
        repository: CONSUMER_REPO,
        studyFile: inlineFix.studyFile,
      });
      const pinnedRes = await resolveCatalogProcedure({
        repository: CONSUMER_REPO,
        instanceId: "service-tests",
        alias: "engineering",
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        with: { paths: ["services/**"] },
        overrides: { budget: { timeout: "5m" } },
      });
      expect(inlineRes.ok && pinnedRes.ok).toBe(true);
      if (inlineRes.ok && pinnedRes.ok && inlineRes.value[0]) {
        const switched = compareUpgrade(inlineRes.value[0], pinnedRes.value);
        expect(switched.ok).toBe(true);
        if (switched.ok) {
          expect(switched.value.provenanceChanged).toBe(true);
          expect(switched.value.discoveryOnlyChange).toBe(false);
        }
      }
    } finally {
      host.cleanup();
    }
  });
});
