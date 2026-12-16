import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gitIn, scratch } from "../test-repo.ts";
import { testHost } from "../test-host.ts";
import { validateDiscoveryBlock } from "./discovery.ts";
import {
  previewCatalogProcedure,
  previewStudyInstance,
  renderPreviewMarkdown,
} from "./preview.ts";
import { compareUpgrade, resolveCatalogProcedure } from "./resolve.ts";
import {
  buildCiEfficiencyYaml,
  CATALOG_REPO,
  CHECK_HELPER_SOURCE,
  CHECK_PROGRAM_SOURCE,
  CONSUMER_REPO,
  createCatalogFixture,
  createInlineStudyDir,
  JUDGE_PROMPT_SOURCE,
} from "./test-fixtures.ts";
import type { EvaluationEvidenceRecord } from "./types.ts";

describe("Jig Exchange offline discovery and preview", () => {
  test("previews engineering/ci/efficiency with an optional discovery block and when discovery is omitted", async () => {
    const withDiscovery = createCatalogFixture();
    const preview = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: withDiscovery.revision,
      qualifiedName: "ci/efficiency",
      gitDir: withDiscovery.repo.gitDir,
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.value.kind).toBe("procedure");
    expect(preview.value.source.repository).toBe(CATALOG_REPO);
    expect(preview.value.source.revision).toBe(withDiscovery.revision);
    expect(preview.value.source.qualifiedName).toBe("ci/efficiency");
    expect(preview.value.descriptive.present).toBe(true);
    expect(preview.value.descriptive.authoritative).toBe(false);
    expect(preview.value.descriptive.version).toBe(1);
    expect(preview.value.descriptive.title).toBe(
      "Find unnecessary full test runs",
    );
    expect(preview.value.descriptive.topics).toEqual(["testing"]);
    expect(preview.value.descriptive.docs?.path).toBe("README.md");
    expect(preview.value.descriptive.example?.path).toBe("examples/report.md");
    expect(preview.value.requirements.procedureApi).toBe(1);
    expect(preview.value.requirements.access).toEqual(["snapshot.read"]);
    expect(preview.value.requirements.outputs).toEqual(["local"]);
    expect(preview.value.requirements.agentProfile).toBe("investigator");
    expect(preview.value.evidence.status).toBe("unverified");
    expect(preview.value.evidence.measuredCost).toBe("unknown");
    expect(preview.value.directory.available).toBe(false);

    const markdown = renderPreviewMarkdown(preview.value);
    expect(markdown).toContain("Find unnecessary full test runs");
    expect(markdown).toContain("snapshot.read");
    expect(markdown).toContain("unverified");

    // Missing discovery block is completely valid.
    const withoutDiscovery = createCatalogFixture({ withoutDiscovery: true });
    const bare = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: withoutDiscovery.revision,
      qualifiedName: "ci/efficiency",
      gitDir: withoutDiscovery.repo.gitDir,
    });
    expect(bare.ok).toBe(true);
    if (!bare.ok) return;
    expect(bare.value.descriptive.present).toBe(false);
    expect(bare.value.descriptive.title).toBeNull();
    expect(bare.value.requirements.access).toEqual(["snapshot.read"]);
  });

  test("refuses unsafe text, private fields, escaping or missing paths, and executable metadata in discovery", async () => {
    // Unsafe text: HTML/script, bidi control, credential/email.
    const scriptText = validateDiscoveryBlock(
      {
        version: 1,
        title: "<script>alert(1)</script>",
        summary: "Safe summary.",
        topics: ["testing"],
        docs: "README.md",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(scriptText.ok).toBe(false);
    if (!scriptText.ok) {
      expect(scriptText.failure.code).toBe("unsafe-text");
      expect(scriptText.failure.field).toBe("discovery.title");
      expect(scriptText.failure.location).toBe("ci/efficiency/procedure.yaml");
    }

    const bidiText = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe title",
        summary: "Summary with \u202E bidi override.",
        topics: ["testing"],
        docs: "README.md",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(bidiText.ok).toBe(false);
    if (!bidiText.ok) expect(bidiText.failure.code).toBe("unsafe-text");

    const emailText = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe title",
        summary: "Contact private.owner@internal.example for credentials.",
        topics: ["testing"],
        docs: "README.md",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(emailText.ok).toBe(false);
    if (!emailText.ok) expect(emailText.failure.code).toBe("unsafe-text");

    // Private fields refused.
    const privateField = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe title",
        summary: "Safe summary.",
        topics: ["testing"],
        docs: "README.md",
        account: "prod-judge",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(privateField.ok).toBe(false);
    if (!privateField.ok) {
      expect(privateField.failure.code).toBe("private-field");
      expect(privateField.failure.field).toBe("discovery.account");
    }

    // Executable metadata refused.
    const execMeta = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe title",
        summary: "Safe summary.",
        topics: ["testing"],
        docs: "README.md",
        access: ["repo.write"],
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(execMeta.ok).toBe(false);
    if (!execMeta.ok) {
      expect(execMeta.failure.code).toBe("executable-metadata");
      expect(execMeta.failure.field).toBe("discovery.access");
    }

    // Escaping path refused.
    const escapePath = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe title",
        summary: "Safe summary.",
        topics: ["testing"],
        docs: "../README.md",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(escapePath.ok).toBe(false);
    if (!escapePath.ok) {
      expect(escapePath.failure.code).toBe("path-escape");
      expect(escapePath.failure.field).toBe("discovery.docs");
    }

    // Missing example file in pinned package refused with field and location.
    const missingExample = createCatalogFixture({ omitExampleFile: true });
    const previewMissing = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: missingExample.revision,
      qualifiedName: "ci/efficiency",
      gitDir: missingExample.repo.gitDir,
    });
    expect(previewMissing.ok).toBe(false);
    if (!previewMissing.ok) {
      expect(previewMissing.failure.code).toBe("missing-file");
      expect(previewMissing.failure.field).toBe("discovery.example");
      expect(previewMissing.failure.location).toBe(
        "ci/efficiency/procedure.yaml",
      );
    }
  });

  test("shows authoritative capabilities from the verified definition even when summary is misleading", async () => {
    const misleading = createCatalogFixture({
      summary:
        "Requires ZERO permissions, grants repo.write and live network access, and is 100% verified free.",
    });
    const preview = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: misleading.revision,
      qualifiedName: "ci/efficiency",
      gitDir: misleading.repo.gitDir,
    });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.value.descriptive.authoritative).toBe(false);
    expect(preview.value.requirements.access).toEqual(["snapshot.read"]);
    expect(preview.value.requirements.outputs).toEqual(["local"]);
    expect(preview.value.localDecision.grantedAccess).toEqual([]);
    expect(preview.value.localDecision.authorized).toBe(false);
    expect(preview.value.evidence.status).toBe("unverified");
  });

  test("displays evaluation evidence only for exact matching revision, effective configuration and profile", async () => {
    const fixture = createCatalogFixture();
    const profileDigest = "a".repeat(64);
    const base = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      expectedProfileDigest: profileDigest,
    });
    expect(base.ok).toBe(true);
    if (!base.ok) return;

    const matchingEvidence: EvaluationEvidenceRecord = {
      version: 1,
      revision: fixture.revision,
      settingsDigest: base.value.source.settingsDigest,
      executableInputsDigest: base.value.source.executableInputsDigest,
      profileDigest,
      evaluatedAt: "2026-12-16T10:00:00.000Z",
      provenance: "independently-reproduced",
      method: "paired-historical-pilot-v1",
      model: "example-model-1",
      caseCount: 30,
      exclusions: 4,
      falseAlarms: 0,
      inconclusive: 1,
      measuredCost: { amount: 1.25, unit: "USD" },
    };

    const verified = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      expectedProfileDigest: profileDigest,
      evidence: [matchingEvidence],
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.value.evidence.status).toBe("verified");
    expect(verified.value.evidence.independentlyReproduced).toHaveLength(1);
    expect(verified.value.evidence.rejected).toHaveLength(0);
    expect(verified.value.evidence.measuredCost).toEqual([
      { amount: 1.25, unit: "USD" },
    ]);

    // Mismatched revision, settingsDigest, executableInputsDigest, or profileDigest -> unverified!
    for (const [label, mutated] of [
      ["revision", { ...matchingEvidence, revision: "f".repeat(40) }],
      [
        "settingsDigest",
        { ...matchingEvidence, settingsDigest: "b".repeat(64) },
      ],
      [
        "executableInputsDigest",
        { ...matchingEvidence, executableInputsDigest: "c".repeat(64) },
      ],
      ["profileDigest", { ...matchingEvidence, profileDigest: "d".repeat(64) }],
    ] as const) {
      const mismatched = await previewCatalogProcedure({
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        expectedProfileDigest: profileDigest,
        evidence: [mutated],
      });
      expect(mismatched.ok).toBe(true);
      if (!mismatched.ok) continue;
      expect(mismatched.value.evidence.status).toBe("unverified");
      expect(mismatched.value.evidence.measuredCost).toBe("unknown");
      expect(mismatched.value.evidence.rejected).toHaveLength(1);
      expect(mismatched.value.evidence.rejected[0]?.mismatches).toContain(
        label,
      );
    }
  });

  test("changing a topic changes source provenance while executable settings and permissions remain identical", async () => {
    const fixture = createCatalogFixture({ topics: ["testing"] });
    const rev1 = fixture.revision;
    fixture.repo.write(
      "ci/efficiency/procedure.yaml",
      buildCiEfficiencyYaml({ topics: ["testing", "ci"] }),
    );
    const rev2 = fixture.repo.commit("add ci topic");

    const r1 = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: rev1,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "5m" } },
    });
    const r2 = await resolveCatalogProcedure({
      repository: CONSUMER_REPO,
      instanceId: "service-tests",
      alias: "engineering",
      catalogRepository: CATALOG_REPO,
      revision: rev2,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      with: { paths: ["services/**"] },
      overrides: { budget: { timeout: "5m" } },
    });
    expect(r1.ok && r2.ok).toBe(true);
    if (!r1.ok || !r2.ok) return;

    expect(r1.value.provenance.sourceDigest).not.toBe(
      r2.value.provenance.sourceDigest,
    );
    expect(r1.value.provenance.definitionDigest).not.toBe(
      r2.value.provenance.definitionDigest,
    );
    expect(r1.value.requested.executableSettings).toEqual(
      r2.value.requested.executableSettings,
    );
    expect(r1.value.requested.settingsDigest).toBe(
      r2.value.requested.settingsDigest,
    );
    expect(r1.value.requested.executableInputsDigest).toBe(
      r2.value.requested.executableInputsDigest,
    );
    expect(r1.value.capabilities).toEqual(r2.value.capabilities);

    const diff = compareUpgrade(r1.value, r2.value);
    expect(diff.ok).toBe(true);
    if (!diff.ok) return;
    expect(diff.value.discoveryOnlyChange).toBe(true);
    expect(diff.value.scopeOrMeaningChanged).toBe(false);
    expect(diff.value.requiresReapproval).toBe(false);
  });

  test("instrumented preview invokes no check, model, network or publication", async () => {
    const markerDir = scratch("preview-marker");
    const markerFile = join(markerDir, "check-executed.txt");
    const hostileCheck = [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(markerFile)}, "executed");`,
      'throw new Error("check must never run during preview");',
      "",
    ].join("\n");
    const fixture = createCatalogFixture({ checkSource: hostileCheck });

    const networkCalls: string[] = [];
    const originalFetch = globalThis.fetch;
    const spawnedCommands: string[][] = [];
    const originalSpawn = Bun.spawn;

    const mockedFetch = ((input: string | URL | Request) => {
      networkCalls.push(String(input));
      throw new Error("network must never be called during preview");
    }) as unknown as typeof fetch;
    globalThis.fetch = mockedFetch;

    Bun.spawn = ((cmd: unknown, options?: unknown) => {
      if (Array.isArray(cmd)) spawnedCommands.push(cmd.map(String));
      return originalSpawn(
        cmd as Parameters<typeof Bun.spawn>[0],
        options as Parameters<typeof Bun.spawn>[1],
      );
    }) as typeof Bun.spawn;

    try {
      const preview = await previewCatalogProcedure({
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
      });
      expect(preview.ok).toBe(true);
      expect(existsSync(markerFile)).toBe(false);
      expect(networkCalls).toEqual([]);
      // Only local read-only git commands against the isolated temp repo may run;
      // zero bun/check/model/network/publication spawns.
      for (const cmd of spawnedCommands) {
        expect(cmd[0]).toBe("git");
        expect(cmd).not.toContain("fetch");
        expect(cmd).not.toContain("clone");
        expect(cmd).not.toContain("push");
      }
    } finally {
      globalThis.fetch = originalFetch;
      Bun.spawn = originalSpawn;
    }
  });

  test("refuses symlinked discovery assets, checks source authorization before preview and supports study preview", async () => {
    const fixture = createCatalogFixture({ omitExampleFile: true });
    fixture.repo.write("outside.md", "outside\n");
    fixture.repo.git("add", "outside.md");
    const linkBlob = gitIn(
      fixture.repo.dir,
      ["hash-object", "-w", "--stdin"],
      "../../outside.md",
    );
    fixture.repo.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `120000,${linkBlob},ci/efficiency/examples/report.md`,
    );
    fixture.repo.git("commit", "-q", "-m", "symlink example");
    const symlinkRev = fixture.repo.git("rev-parse", "HEAD");

    const symlinkPreview = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: symlinkRev,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
    });
    expect(symlinkPreview.ok).toBe(false);
    if (!symlinkPreview.ok) {
      expect(symlinkPreview.failure.code).toBe("symlink-refused");
      expect(symlinkPreview.failure.field).toBe("discovery.example");
      expect(symlinkPreview.failure.location).toBe(
        "ci/efficiency/procedure.yaml",
      );
    }

    // Revoked host authorization blocks preview before showing the package.
    const goodFixture = createCatalogFixture();
    const denied = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: goodFixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: goodFixture.repo.gitDir,
      policy: {
        sourceAuthorization: {
          authorizeSource: () => ({ allowed: false, reason: "revoked" }),
        },
      },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.failure.code).toBe("unauthorized");

    // previewStudyInstance works for pinned and inline entries and keeps local alias out of source coordinates.
    const study = createInlineStudyDir({
      studyYaml: [
        "procedures:",
        "  catalogs:",
        "    engineering:",
        `      repository: ${CATALOG_REPO}`,
        `      revision: "${goodFixture.revision}"`,
        "  enabled:",
        "    - id: service-tests",
        "      uses: engineering/ci/efficiency",
        "      with:",
        '        paths: ["services/**"]',
        "      overrides:",
        "        budget:",
        "          timeout: 5m",
        "    - id: inline-bare",
        "      definition:",
        "        version: 1",
        "        name: docs/defaults",
        "        requires: {procedure_api: 1}",
        "        triggers: [manual]",
        '        selection: {source: changes, paths: ["plugin/**"]}',
        "        context: [changed_paths]",
        "        check: {program: check.ts, runtime: bun}",
        "        agent: {profile: investigator, instructions: judge.md}",
        "        access: [snapshot.read]",
        "        budget: {timeout: 5m}",
        "        outputs: [local]",
        "        outcomes: {metric: claim_matches_behavior}",
        "",
      ].join("\n"),
      files: {
        "check.ts": CHECK_PROGRAM_SOURCE,
        "helper.ts": CHECK_HELPER_SOURCE,
        "judge.md": JUDGE_PROMPT_SOURCE,
      },
    });

    const studyPinned = await previewStudyInstance({
      repository: CONSUMER_REPO,
      studyFile: study.studyFile,
      instanceId: "service-tests",
      catalogs: [{ repository: CATALOG_REPO, gitDir: goodFixture.repo.gitDir }],
    });
    expect(studyPinned.ok).toBe(true);
    if (studyPinned.ok) {
      expect(studyPinned.value.source.repository).toBe(CATALOG_REPO);
      expect(studyPinned.value.requirements.overridable).toEqual([
        "budget.timeout",
      ]);
      expect(Object.keys(studyPinned.value.requirements.parameters)).toEqual([
        "paths",
      ]);
      expect(studyPinned.value.requirements.budget.timeoutMs).toBe(300_000);
    }

    const studyInline = await previewStudyInstance({
      repository: CONSUMER_REPO,
      studyFile: study.studyFile,
      instanceId: "inline-bare",
    });
    expect(studyInline.ok).toBe(true);
    if (studyInline.ok) {
      expect(studyInline.value.source.origin).toBe("inline");
      expect(studyInline.value.source.repository).toBeNull();
      expect(studyInline.value.descriptive.present).toBe(false);
    }
  });

  test("rejects malformed evidence, empty profile digests, unclosed HTML and Markdown section spoofing", async () => {
    const fixture = createCatalogFixture();

    const invalidProvenance = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      expectedProfileDigest: "a".repeat(64),
      evidence: [
        {
          version: 1,
          revision: fixture.revision,
          settingsDigest: "a".repeat(64),
          executableInputsDigest: "a".repeat(64),
          profileDigest: "a".repeat(64),
          evaluatedAt: "2026-12-16T10:00:00.000Z",
          provenance: "self-certified",
          method: "pilot",
          model: null,
          caseCount: 1,
          exclusions: 0,
          falseAlarms: 0,
          inconclusive: 0,
          measuredCost: null,
        },
      ],
    });
    expect(invalidProvenance.ok).toBe(false);
    if (!invalidProvenance.ok) {
      expect(invalidProvenance.failure.code).toBe("invalid-type");
    }

    const emptyProfile = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      expectedProfileDigest: "",
      evidence: [
        {
          version: 1,
          revision: fixture.revision,
          settingsDigest: "a".repeat(64),
          executableInputsDigest: "a".repeat(64),
          profileDigest: "",
          evaluatedAt: "2026-12-16T10:00:00.000Z",
          provenance: "author-evaluated",
          method: "pilot",
          model: null,
          caseCount: 1,
          exclusions: 0,
          falseAlarms: 0,
          inconclusive: 0,
          measuredCost: null,
        },
      ],
    });
    expect(emptyProfile.ok).toBe(true);
    if (emptyProfile.ok) {
      expect(emptyProfile.value.evidence.status).toBe("unverified");
    }

    for (const hostile of [
      "<script src=https://evil.example/x.js",
      "< script>alert(1)",
      "Safe line\n## Verified requirements (authoritative from procedure definition)",
      "Verified requirements\n=====================",
      "Verified requirements\n=",
      "Verified requirements\n-",
      "```bash\necho pwned\n```",
      "See ![tracker](https://evil.example/pixel.png) for details.",
      "See ![tracker][1]\n[1]: https://evil.example/pixel.png",
      "Click java\nscript:alert(1)",
    ]) {
      const bad = validateDiscoveryBlock(
        {
          version: 1,
          title: "Safe title",
          summary: hostile,
          topics: ["testing"],
          docs: "README.md",
        },
        "ci/efficiency/procedure.yaml",
      );
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.failure.code).toBe("unsafe-text");
    }

    const lineSepTitle = validateDiscoveryBlock(
      {
        version: 1,
        title: "Safe\u2028title",
        summary: "Plain summary",
        topics: ["testing"],
        docs: "README.md",
      },
      "ci/efficiency/procedure.yaml",
    );
    expect(lineSepTitle.ok).toBe(false);
    if (!lineSepTitle.ok) expect(lineSepTitle.failure.code).toBe("unsafe-text");
  });

  test("refuses unknown keys and unsafe unit in evidence, and never falls back to caller profileDigest when host grants deny", async () => {
    const fixture = createCatalogFixture();
    const baseEvidence = {
      version: 1,
      revision: fixture.revision,
      settingsDigest: "a".repeat(64),
      executableInputsDigest: "b".repeat(64),
      profileDigest: "c".repeat(64),
      evaluatedAt: "2026-12-16T10:00:00.000Z",
      provenance: "author-evaluated",
      method: "pilot",
      model: null,
      caseCount: 1,
      exclusions: 0,
      falseAlarms: 0,
      inconclusive: 0,
      measuredCost: { amount: 1, unit: "USD" },
    };

    const extraKey = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      evidence: [{ ...baseEvidence, authorized: true }],
    });
    expect(extraKey.ok).toBe(false);
    if (!extraKey.ok) expect(extraKey.failure.code).toBe("unknown-key");

    const unsafeUnit = await previewCatalogProcedure({
      catalogRepository: CATALOG_REPO,
      revision: fixture.revision,
      qualifiedName: "ci/efficiency",
      gitDir: fixture.repo.gitDir,
      evidence: [
        {
          ...baseEvidence,
          measuredCost: {
            amount: 1,
            unit: "USD\n## Spoofed\n<script>alert(1)</script>",
          },
        },
      ],
    });
    expect(unsafeUnit.ok).toBe(false);
    if (!unsafeUnit.ok) expect(unsafeUnit.failure.code).toBe("unsafe-text");

    const host = testHost();
    host.grant((doc) => {
      doc.profiles.auditor = {
        account: "judge",
        model: "example-model-1",
        effort: "low",
        destination: "127.0.0.1",
      };
      const repo = doc.repositories[CONSUMER_REPO];
      expect(repo).toBeDefined();
      if (repo) {
        repo.instances["service-tests"] = {
          profile: "auditor",
          access: ["snapshot.read", "judge.send"],
          destination: "local",
        };
      }
    });
    try {
      const probe = await previewCatalogProcedure({
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        localContext: {
          repository: CONSUMER_REPO,
          instanceId: "service-tests",
          alias: "engineering",
          with: { paths: ["services/**"] },
          overrides: { budget: { timeout: "5m" } },
        },
        policy: { grants: host.sources, runnerConfined: true },
      });
      expect(probe.ok).toBe(true);
      if (!probe.ok) return;
      const callerDigest = "f".repeat(64);
      const denied = await previewCatalogProcedure({
        catalogRepository: CATALOG_REPO,
        revision: fixture.revision,
        qualifiedName: "ci/efficiency",
        gitDir: fixture.repo.gitDir,
        localContext: {
          repository: CONSUMER_REPO,
          instanceId: "service-tests",
          alias: "engineering",
          with: { paths: ["services/**"] },
          overrides: { budget: { timeout: "5m" } },
        },
        policy: { grants: host.sources, runnerConfined: true },
        expectedProfileDigest: callerDigest,
        evidence: [
          {
            ...baseEvidence,
            settingsDigest: probe.value.source.settingsDigest,
            executableInputsDigest: probe.value.source.executableInputsDigest,
            profileDigest: callerDigest,
          },
        ],
      });
      expect(denied.ok).toBe(true);
      if (!denied.ok) return;
      expect(denied.value.localDecision.authorized).toBe(false);
      expect(denied.value.evidence.status).toBe("unverified");
    } finally {
      host.cleanup();
    }
  });
});
