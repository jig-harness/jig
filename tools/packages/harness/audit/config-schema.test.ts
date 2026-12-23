/**
 * The configuration schema is the one list of `.config/jig.yaml` fields.
 * These tests keep the two other places that list them in step with it:
 * CONFIGURATION.md (every field documented, with the same readers, and a
 * complete example that passes) and the skills that read the fields (the
 * value sets they accept).
 */
import {
  REPOSITORY_ONLY_FIELDS,
  USER_ONLY_FIELDS,
} from "../../../../plugin/shared/config-layers.ts";
import {
  AUTONOMY_LEVELS,
  DEFAULT_LEVEL,
} from "../../../../plugin/shared/autonomy.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "../../../../plugin/shared/yaml.ts";
import { LABEL_KEYS } from "../../../../plugin/shared/tracker-labels.ts";
import {
  ISSUE_LINKS,
  KNOWN_KEYS,
  OPEN_AS,
  parsePrPolicy,
  STACKING_MODES,
  TITLE_FORMATS,
} from "../../../../plugin/shared/drive/pr-policy.ts";
import {
  DEFAULT_ADAPTER,
  parseTrackerConfig,
} from "../../../../plugin/shared/tracker/config.ts";
import {
  DEFAULT_ISSUE_TYPE,
  LINKED_RELATIONS,
  RESOLVED_STATES,
} from "../../../../plugin/shared/tracker/jira/settings.ts";
import {
  DEFAULT_STATES_FROM,
  DEFAULT_STATUS_FIELD,
  GITHUB_STATE_SOURCES,
  PRIORITY_NAMES,
} from "../../../../plugin/shared/tracker/github/settings.ts";
import { REVIEWER_EVIDENCE } from "../../../../plugin/shared/reviewer-profiles.ts";
import { specialCiSettings } from "../../../../packages/harness/src/skills/drive-pr/lib/ci-special-checks.ts";
import {
  ARM_DRIVE_MODES,
  DEFAULT_ARM_DRIVE,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_PASS_DEADLINE_RETRIES,
  DEFAULT_PASS_TRANSPORT_RETRIES,
  DEFAULT_CODEX_BYPASS,
  DEFAULT_PASS_ARGS,
  DEFAULT_PASS_MODEL,
  PASS_ARG_PATTERN,
  passArgsProblem,
  refusedPassArgs,
  PASS_MODEL_PATTERN,
} from "../../../../plugin/shared/drive/overlay.ts";
import { DEFAULT_REVIEWER_POLL_MAX_SECONDS } from "../../../../plugin/shared/drive/status/reviewer-poll.ts";
import {
  DEFAULT_GROWTH_FLOOR_LINES,
  DEFAULT_GROWTH_RATIO,
  DEFAULT_GROWTH_ROUNDS,
} from "../../../../packages/harness/src/skills/drive-pr/lib/status/growth.ts";
import {
  DEFAULT_MAX_TOTAL_ROUNDS,
  MAX_TOTAL_ROUNDS_BOUND,
  MIN_WALL_CLOCK_HOURS,
} from "../../../../packages/harness/src/skills/drive-pr/lib/circuit-settings.ts";
import {
  CODEX_PASS_ARG_PATTERN,
  codexPassArgsProblem,
  DEFAULT_CODEX_PASS_ARGS,
} from "../../../../plugin/shared/drive/codex-pass-args.ts";
import { readStatusPolling } from "../../../../packages/harness/src/skills/drive-pr/lib/status/poll-pacing.ts";
import { CI_REPAIR_ROUNDS_DEFAULT } from "../../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";
import {
  DEFAULT_CHURN_ROUNDS,
  MAX_CHURN_ROUNDS,
  MIN_CHURN_ROUNDS,
} from "../../../../packages/harness/src/skills/drive-pr/lib/state/churn.ts";
import { DEFAULT_HOTSPOT_MIN_MERGES } from "../../../../packages/harness/src/shared/conflicts/classify.ts";
import { SKILL_NAME_PATTERN } from "../../../../packages/harness/src/shared/ci-status.ts";
import { DEFAULT_REMOTE } from "../../../../plugin/shared/consumer.ts";
import {
  BOARD_CONFIG_KEYS,
  BOARD_STAGES,
  COLUMN_ID,
} from "../../../../plugin/shared/orca-board.ts";
import { DEFAULT_LABELS } from "../../../../plugin/shared/pr-labels/projection.ts";
import { DEFAULT_SCANNER_APPS } from "../../../../packages/harness/src/skills/resolve-review-comments/lib/scanner-annotations.ts";
import { DEFAULT_BLOCK } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import {
  DEFAULT_MAX_PLAN_AGE_DAYS,
  DEFAULT_SCOPE,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import { parseWorkTypes } from "../../../../plugin/shared/pickup/work-types.ts";
import {
  DEFAULT_POST_MERGE,
  POST_MERGE_STATES,
} from "../../../../packages/harness/src/shared/pickup/post-merge.ts";
import {
  parseRouting,
  RAISE_FIELDS,
  ROUTING_FIELDS,
} from "../../../../plugin/shared/pickup/routing.ts";
import {
  CANONICAL_STATES,
  knownAdapters,
} from "../../../../packages/harness/src/shared/tracker/index.ts";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import { skillValidation } from "../../../../packages/harness/src/skills/audit/lib/section-validation.ts";
import {
  DEFAULT_OUTPUT_LINES,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_TIMEOUT_MINUTES,
  MAX_TIMEOUT_MINUTES,
  verifySettings,
} from "../../../../plugin/shared/evidence-record.ts";
import {
  MODES,
  parseReflection,
  STORE_KINDS,
} from "../../../../packages/harness/src/shared/reflection/settings.ts";
import {
  DEFAULTS as CHANGELOG_DEFAULTS,
  FIELDS as CHANGELOG_FIELDS,
  parseChangelogSection,
} from "../../../../plugin/shared/changelog/config.ts";
import { FORMAT_IDS } from "../../../../plugin/shared/changelog/formats.ts";
import { ARM_IDS } from "../../../../packages/harness/src/shared/followup/arms.ts";
import {
  ACT_IDS,
  LEVELS,
} from "../../../../packages/harness/src/shared/followup/authority.ts";
import {
  REPO_ARM_FORMS,
  REPO_ARM_ID_PATTERN,
  REPO_ARM_SKILL_PATTERN,
} from "../../../../packages/harness/src/shared/followup/repo-arm-parse.ts";
import { parseFollowupSettings } from "../../../../packages/harness/src/shared/followup/settings.ts";
import { DEFAULT_TAXONOMY } from "../../../../plugin/shared/taxonomy/config.ts";
import { SAFE_KEY_COMPONENT_PATTERN } from "../../../../packages/harness/src/skills/resolve-review-comments/lib/batch-description.ts";
import {
  DEFAULT_AREA as CODE_STATS_DEFAULT_AREA,
  FIELDS as CODE_STATS_FIELDS,
  parseCodeStatsConfig,
} from "../../../../packages/harness/src/skills/code-stats/lib/config.ts";
import { KINDS as CODE_STATS_KINDS } from "../../../../packages/harness/src/skills/code-stats/lib/model.ts";
import {
  DEFAULT_MAX_ITEMS,
  DEFAULT_POINT_BUDGET,
  DEFAULT_RANKING,
  RANKING_FIELDS,
  WORK_BATCH_FIELDS,
  parseWorkBatchSection,
} from "../../../../packages/harness/src/skills/work-batch/lib/policy.ts";
import {
  DEFAULT_STALE_AFTER_DAYS,
  DEFAULT_PROMOTED_STATUSES,
  DEFAULT_INDEX_SETTINGS,
  FIELDS as DOCS_FIELDS,
  INDEX_FIELDS,
} from "../../../../packages/harness/src/skills/docs/lib/settings.ts";
import {
  DEFAULT_BODY_SECTION,
  DEFAULT_VERIFICATION_SECTION,
  parseSpecsConfig,
  SPECS_FIELDS,
} from "../../../../plugin/shared/spec/config.ts";
import { ADAPTERS } from "../../../../plugin/shared/spec/registry.ts";
import { sweepSettings } from "../../../../packages/harness/src/skills/file-issue/lib/sweep-settings.ts";
import {
  DEFAULT_MINUTES,
  MOST_MINUTES,
} from "../../../../packages/dispatcher/src/host/setup.ts";
import { PULL_REQUEST_KEYS } from "../../../../packages/dispatcher/src/publisher/dashboard-preview.ts";
import { DEFAULT_SETUP_TIMEOUT_SEC } from "../../../../plugin/shared/repo-commands.ts";
import { runScript } from "./helpers.ts";

const plugin = join(import.meta.dir, "../../../../plugin");
const repoRoot = join(plugin, "..");
const schema = loadSchema();
const field = (path: string) => schema.fields.find((f) => f.path === path);
const priorityDefaults = {
  "priorities.start_policy.unallocated": "start",
  "priorities.start_policy.hold_bug_other": false,
  "priorities.start_policy.objective_bugs": false,
};
const under = (prefix: string) =>
  schema.fields
    .filter((f) => f.path.startsWith(`${prefix}.`))
    .map((f) => f.path.slice(prefix.length + 1));

/** The overlay field rows of CONFIGURATION.md, with their "Read by" cells. */
function documentedFields(): Map<string, string[] | null> {
  const rows = new Map<string, string[] | null>();
  let skip = false;
  let readBy = -1;
  for (const line of readFileSync(
    join(plugin, "CONFIGURATION.md"),
    "utf8",
  ).split("\n")) {
    if (line.startsWith("#")) {
      // The triage and fleet-health files, the hub's settings file and the retired dashboard settings (which the audit schema no longer lists) are separate from the overlay's fields.
      skip =
        /^### (The |Retired dashboard settings)|^## (What is derived|Environment variables|Complete example|The hub's settings file)/.test(
          line,
        );
      continue;
    }
    if (skip || !line.startsWith("|")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells[0] === "Field") {
      readBy = cells.indexOf("Read by");
      continue;
    }
    const name = /^`([a-z_.]+)`$/.exec(cells[0] ?? "")?.[1];
    if (!name?.includes(".")) continue;
    rows.set(
      name,
      readBy < 0
        ? null
        : (cells[readBy] ?? "")
            .replace(/\([^)]*\)/g, "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
    );
  }
  return rows;
}

function completeExample(): Record<string, unknown> {
  const doc = readFileSync(join(plugin, "CONFIGURATION.md"), "utf8");
  const block = /## Complete example[\s\S]*?```yaml\n([\s\S]*?)```/.exec(
    doc,
  )?.[1];
  if (!block) throw new Error("CONFIGURATION.md has no complete example");
  return load(block) as Record<string, unknown>;
}

test("documents the dispatch machine file's validation share in the audit schema", () => {
  const validation = schema.machineFields?.find(
    ({ path }) => path === "load.validation",
  );
  expect(validation).toMatchObject({
    type: "number",
    min: Number.MIN_VALUE,
    max: 1,
    default: 1,
    read_by: ["dispatch"],
  });
});

describe("CONFIGURATION.md", () => {
  const documented = documentedFields();

  test("documents exactly the schema's fields", () => {
    expect([...documented.keys()].sort()).toEqual(
      schema.fields.map((f) => f.path).sort(),
    );
  });

  test("marks as repository-only exactly the fields the user file refuses", () => {
    expect(
      schema.fields
        .filter((f) => f.repository_only)
        .map((f) => f.path)
        .sort(),
    ).toEqual([...REPOSITORY_ONLY_FIELDS].sort());
  });

  test("marks as user-only exactly the fields a repository's file refuses", () => {
    const [dotted, whole] = [
      USER_ONLY_FIELDS.filter((f) => f.includes(".")),
      USER_ONLY_FIELDS.filter((f) => !f.includes(".")),
    ];
    expect(
      schema.fields
        .filter((f) => f.user_only)
        .map((f) => f.path)
        .sort(),
    ).toEqual([...dotted].sort());
    // A field with no section has no entry of its own: the schema refuses it whole.
    for (const name of whole)
      expect(Object.keys(schema.refused)).toContain(name);
  });

  test("names the same readers as the schema", () => {
    for (const [path, readers] of documented)
      if (readers !== null)
        expect([path, readers.sort()]).toEqual([
          path,
          [...(field(path)?.read_by ?? [])].sort(),
        ]);
  });

  test("its complete example sets every active field and passes the schema and the skills", () => {
    const example = completeExample();
    const findings = checkConfig(example, schema);
    expect(findings.filter((f) => !f.id.startsWith("deprecated:"))).toEqual([]);
    expect(() => parsePrPolicy(example)).not.toThrow();
    expect(() => parseTrackerConfig(example)).not.toThrow();
    expect(() => readStatusPolling(example)).not.toThrow();
    expect(() => parseWorkTypes(example)).not.toThrow();
    expect(() => parseRouting(example, parseWorkTypes(example))).not.toThrow();
    expect(() => parseReflection(example.reflection, repoRoot)).not.toThrow();
    expect(parseChangelogSection(example.changelog)).not.toBeNull();
    const adapters = ADAPTERS.map(({ name }) => name);
    expect(() => parseSpecsConfig(example.specs, adapters)).not.toThrow();
    const set = (path: string) =>
      path
        .split(".")
        .reduce<unknown>(
          (node, key) => (node as Record<string, unknown> | undefined)?.[key],
          example,
        );
    // The example may omit deprecated keys. A repository file refuses host-only keys.
    for (const f of schema.fields) {
      const present = set(f.path) !== undefined;
      if (!present && f.deprecated !== undefined) continue;
      expect([f.path, present]).toEqual([f.path, f.user_only !== true]);
    }
  });
});

test("its complete example's code_stats section passes the skill", () => {
  expect(() =>
    parseCodeStatsConfig(completeExample().code_stats),
  ).not.toThrow();
});

test("its complete example's verify section passes the evidence record", () => {
  expect(() =>
    verifySettings(completeExample().verify, repoRoot),
  ).not.toThrow();
});

test("its complete example's work_batch section passes the skill", () => {
  const example = completeExample();
  const { batchSizes } = parseTrackerConfig(example).labels;
  expect(() => parseWorkBatchSection(example, batchSizes)).not.toThrow();
});

test("its complete example's followup section passes the skill", () => {
  expect(parseFollowupSettings(completeExample()).ok).toBe(true);
});

describe("followup.release_item_labels", () => {
  test.each([
    ["omitted", {}, true],
    ["null", { release_item_labels: null }, true],
    ["empty list", { release_item_labels: [] }, true],
    [
      "label names",
      { release_item_labels: ["area:release", "release owed"] },
      true,
    ],
    ["repeated name", { release_item_labels: ["release", "release"] }, true],
    ["scalar", { release_item_labels: "release" }, false],
    ["mapping", { release_item_labels: { name: "release" } }, false],
    ["empty name", { release_item_labels: [""] }, false],
    ["whitespace-only name", { release_item_labels: [" \t\n"] }, false],
    ["non-string item", { release_item_labels: ["release", 1] }, false],
  ] as const)(
    "checks %s against the runtime parser",
    (_case, followup, accepted) => {
      const config = { followup };
      expect(parseFollowupSettings(config).ok).toBe(accepted);
      expect(
        checkConfig(config, schema).map(({ id, severity }) => [id, severity]),
      ).toEqual(
        accepted ? [] : [["type:followup.release_item_labels", "error"]],
      );
    },
  );
});

test("its complete example's file_issue section passes the skill", () => {
  expect(sweepSettings(completeExample()).move).toBe(false);
});

describe("the reading skills", () => {
  test("accept the value sets the schema lists", () => {
    expect(field("pull_requests.stacking")?.values).toEqual([
      ...STACKING_MODES,
    ]);
    expect(field("pull_requests.open_as")?.values).toEqual([...OPEN_AS]);
    expect(field("do_item.arm_drive")?.values).toEqual([...ARM_DRIVE_MODES]);
    expect(field("review.reviewer_evidence")?.values).toEqual([
      ...REVIEWER_EVIDENCE,
    ]);
    expect(field("do_item.post_merge_state")?.values).toEqual([
      ...POST_MERGE_STATES,
    ]);
    expect(field("ci.repair_skill")?.pattern).toBe(SKILL_NAME_PATTERN.source);
    expect(field("drive.pass_args")?.items).toEqual({
      type: "string",
      pattern: PASS_ARG_PATTERN.source,
    });
    expect(field("pull_requests.issue_link")?.values).toEqual([...ISSUE_LINKS]);
    expect(field("pull_requests.title_format")?.values).toEqual([
      ...TITLE_FORMATS,
    ]);
    expect(field("issue_tracker.states")?.keys).toEqual([...CANONICAL_STATES]);
    expect(field("issue_tracker.adapter")?.values).toEqual(knownAdapters());
    expect(field("reflection.store")?.values).toEqual([...STORE_KINDS]);
    expect(field("reflection.mode")?.values).toEqual([...MODES]);
    expect(field("changelog.format")?.values).toEqual([...FORMAT_IDS]);
    expect(field("followup.off")?.items).toEqual({
      type: "enum",
      values: [...ARM_IDS],
    });
    expect(field("followup.authority")?.keys).toEqual([...ACT_IDS]);
    expect(field("followup.authority")?.values_type).toEqual({
      type: "enum",
      values: [...LEVELS],
    });
  });

  test("accept the same model names as the drive", () => {
    const passModelPattern = field("drive.pass_model")?.pattern;
    expect(passModelPattern).toBeDefined();
    const schemaPassModel = new RegExp(passModelPattern as string);
    for (const value of [
      "sonnet",
      "provider/model",
      "-sonnet",
      "has space",
      "has,comma",
      "has;semicolon",
      "has=equals",
      "模型",
      "\u{10400}-model",
      "model\uD800",
      "model\uDC00",
      "\uD800\uD800\uDC00",
      "\uDC00\uD800\uDC00",
      "has\u2003em",
      ...[
        0x00a0, 0x1680, 0x2000, 0x2007, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
        0xfeff,
      ].map((code) => `has${String.fromCodePoint(code)}space`),
      ...[
        ...Array.from({ length: 0x20 }, (_, i) => i),
        ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
      ].map((code) => `has${String.fromCodePoint(code)}control`),
      "",
      ...[
        0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066,
        0x2067, 0x2068, 0x2069,
      ].map((code) => `has${String.fromCodePoint(code)}control`),
    ]) {
      expect(schemaPassModel.test(value)).toBe(PASS_MODEL_PATTERN.test(value));
      const findings = checkConfig({ drive: { pass_model: value } }, schema);
      if (PASS_MODEL_PATTERN.test(value)) {
        expect(findings).toEqual([]);
      } else {
        expect(findings.map((f) => `${f.id}:${f.severity}`)).toEqual([
          "type:drive.pass_model:error",
        ]);
      }
    }
    // Each lone surrogate is refused on its own, independent of the other pattern.
    for (const value of [
      "model\uDC00",
      "\uDC00model",
      "a\uD800\u{10400}",
      "\u{10400}\uDC00",
    ]) {
      expect(schemaPassModel.test(value)).toBe(false);
      expect(PASS_MODEL_PATTERN.test(value)).toBe(false);
    }
    // A non-ASCII letter is an ordinary model character: both validators accept it.
    expect(schemaPassModel.test("模型")).toBe(true);
    expect(PASS_MODEL_PATTERN.test("模型")).toBe(true);
    expect(checkConfig({ drive: { pass_model: "模型" } }, schema)).toEqual([]);
    // A supplementary-plane letter is an ordinary model character too.
    expect(schemaPassModel.test("\u{10400}-model")).toBe(true);
    expect(PASS_MODEL_PATTERN.test("\u{10400}-model")).toBe(true);
  });

  test("type a repository arm's keys as the follow-up reads them", () => {
    const items = field("followup.arms")?.items as
      | { fields: Record<string, { pattern?: string }> }
      | undefined;
    const fields = items?.fields ?? {};
    expect(Object.keys(fields)).toEqual([
      "id",
      "title",
      "when",
      ...REPO_ARM_FORMS,
    ]);
    expect(fields.id?.pattern).toBe(REPO_ARM_ID_PATTERN.source);
    expect(fields.skill?.pattern).toBe(REPO_ARM_SKILL_PATTERN.source);
  });

  test("map the board stages the Orca card moves through", () => {
    expect(field("orca.board")?.keys).toEqual(
      BOARD_STAGES.map((s) => BOARD_CONFIG_KEYS[s]),
    );
    expect(field("orca.board")?.values_type).toEqual({
      type: "string",
      pattern: COLUMN_ID.source,
    });
  });

  test("accept the spec adapters the resolver has", () => {
    expect(field("specs.adapters")?.items).toEqual({
      type: "enum",
      values: ADAPTERS.map((a) => a.name),
    });
  });

  test("read the routing section's fields", () => {
    expect(under("routing").sort()).toEqual(
      ROUTING_FIELDS.flatMap((f) =>
        f === "raise" ? RAISE_FIELDS.map((r) => `raise.${r}`) : [f],
      ).sort(),
    );
  });

  test("accept the GitHub adapter's value sets the schema lists", () => {
    expect(field("issue_tracker.github.states_from")?.values).toEqual([
      ...GITHUB_STATE_SOURCES,
    ]);
    expect(field("issue_tracker.github.priority_labels")?.keys).toEqual([
      ...PRIORITY_NAMES,
    ]);
  });

  test("accept the Jira adapter's value sets the schema lists", () => {
    expect(field("issue_tracker.jira.priorities")?.keys).toEqual([
      ...PRIORITY_NAMES,
    ]);
    expect(field("issue_tracker.jira.resolutions")?.keys).toEqual([
      ...RESOLVED_STATES,
    ]);
    expect(field("issue_tracker.jira.link_types")?.keys).toEqual([
      ...LINKED_RELATIONS,
    ]);
  });

  test("read the code_stats section's fields, all of them repository-only", () => {
    expect(under("code_stats").sort()).toEqual([...CODE_STATS_FIELDS].sort());
    expect(field("code_stats.kinds")?.keys).toEqual([...CODE_STATS_KINDS]);
    for (const f of schema.fields.filter((f) =>
      f.path.startsWith("code_stats."),
    ))
      expect([f.path, f.repository_only]).toEqual([f.path, true]);
  });

  test("read the docs section's fields", () => {
    expect(
      [...new Set(under("docs").map((path) => path.split(".")[0]))].sort(),
    ).toEqual([...DOCS_FIELDS].sort());
    expect(under("docs.index").sort()).toEqual([...INDEX_FIELDS].sort());
  });

  test("read the changelog section's fields, all of them repository-only", () => {
    expect(under("changelog").sort()).toEqual([...CHANGELOG_FIELDS].sort());
    for (const f of schema.fields.filter((f) =>
      f.path.startsWith("changelog."),
    )) {
      expect([f.path, f.repository_only]).toEqual([f.path, true]);
      // `next` until the release stamps the version it ships in.
      expect([f.path, f.since]).toEqual([
        f.path,
        expect.stringMatching(/^(next|\d+\.\d+\.\d+)$/),
      ]);
    }
  });

  test("configuration fit rejects a ready pool type outside the taxonomy", () => {
    const example = completeExample();
    (example.issue_tracker as Record<string, unknown>).taxonomy =
      "label-taxonomy.yaml";
    example.dispatch = {
      ...(example.dispatch as Record<string, unknown>),
      pool: { states: ["backlog"], types: ["not-a-configured-type"] },
    };
    const findings = skillValidation(
      example,
      join(repoRoot, ".config/jig.yaml"),
      repoRoot,
    );
    expect(
      findings.some((finding) =>
        finding.message.includes(
          "dispatch.pool.types: 'not-a-configured-type'",
        ),
      ),
    ).toBe(true);
  });

  test("use the defaults the schema lists", () => {
    const policy = parsePrPolicy({}),
      statusPolling = readStatusPolling({});
    const defaults = Object.fromEntries(
      schema.fields
        .filter((f) => f.default !== undefined)
        .map((f) => [f.path, f.default]),
    );
    expect(defaults).toEqual({
      ...priorityDefaults,
      "pull_requests.stacking": policy.stacking,
      "pull_requests.mark_ready": policy.markReady,
      "pull_requests.merge.mode": "merge",
      "pull_requests.merge.check": "always",
      "pull_requests.branch_name": policy.branchName,
      "pull_requests.issue_link": policy.issueLink,
      "drive.max_rounds": DEFAULT_MAX_ROUNDS,
      "drive.max_total_rounds": DEFAULT_MAX_TOTAL_ROUNDS,
      "drive.status_poll.waiting_share": statusPolling.waitingShare,
      "drive.status_poll.max_interval_seconds":
        statusPolling.maxIntervalSeconds,
      "drive.churn_rounds": DEFAULT_CHURN_ROUNDS,
      "drive.growth_rounds": DEFAULT_GROWTH_ROUNDS,
      "drive.growth_ratio": DEFAULT_GROWTH_RATIO,
      "drive.growth_floor_lines": DEFAULT_GROWTH_FLOOR_LINES,
      "drive.pass_deadline_retries": DEFAULT_PASS_DEADLINE_RETRIES,
      "drive.pass_transport_retries": DEFAULT_PASS_TRANSPORT_RETRIES,
      "drive.ci_repair_rounds": CI_REPAIR_ROUNDS_DEFAULT,
      "drive.pass_model": DEFAULT_PASS_MODEL,
      "drive.pass_args": DEFAULT_PASS_ARGS,
      "drive.codex_bypass": DEFAULT_CODEX_BYPASS,
      "ci.hold_sentinels": specialCiSettings({}).holdSentinels,
      "ci.advisory_checks": specialCiSettings({}).advisoryChecks,
      "ci.rerun_failed_once": true,
      "drive.codex_pass_args": DEFAULT_CODEX_PASS_ARGS,
      "do_item.arm_drive": DEFAULT_ARM_DRIVE,
      "do_item.post_merge_state": DEFAULT_POST_MERGE.state,
      "gates.single_file_test_cap": "fail",
      "issue_tracker.adapter": DEFAULT_ADAPTER,
      "issue_tracker.github.states_from": DEFAULT_STATES_FROM,
      "issue_tracker.github.status_field": DEFAULT_STATUS_FIELD,
      "issue_tracker.jira.issue_type": DEFAULT_ISSUE_TYPE,
      "issue_tracker.taxonomy": DEFAULT_TAXONOMY,
      "do_item.execution_plan_block": DEFAULT_BLOCK,
      "plan_epic.max_plan_age_days": DEFAULT_MAX_PLAN_AGE_DAYS,
      "plan_epic.scope.candidates": DEFAULT_SCOPE.candidates,
      "plan_epic.scope.destination": DEFAULT_SCOPE.destination,
      "plan_epic.scope.signs": DEFAULT_SCOPE.signs,
      "plan_epic.scope.follow_up_type": DEFAULT_SCOPE.followUpType,
      "changelog.notes_dir": CHANGELOG_DEFAULTS.notesDir,
      "changelog.authors": CHANGELOG_DEFAULTS.authors,
      "changelog.tag_prefix": CHANGELOG_DEFAULTS.tagPrefix,
      "changelog.release.push": CHANGELOG_DEFAULTS.push,
      "changelog.release.branch": CHANGELOG_DEFAULTS.branch,
      "changelog.release.rerun_failed_gates":
        CHANGELOG_DEFAULTS.rerunFailedGates,
      "changelog.release.tagged_by": CHANGELOG_DEFAULTS.taggedBy,
      "changelog.consumer_actions": CHANGELOG_DEFAULTS.consumerActions,
      "code_stats.default_area": CODE_STATS_DEFAULT_AREA,
      "docs.stale_after_days": DEFAULT_STALE_AFTER_DAYS,
      "docs.promoted_statuses": DEFAULT_PROMOTED_STATUSES,
      "docs.index.descriptions_from_readme":
        DEFAULT_INDEX_SETTINGS.descriptionsFromReadme,
      "docs.index.order": DEFAULT_INDEX_SETTINGS.order,
      "work_batch.point_budget": DEFAULT_POINT_BUDGET,
      "work_batch.max_items": DEFAULT_MAX_ITEMS,
      "work_batch.ranking.provenance": DEFAULT_RANKING.provenance,
      "work_batch.ranking.shared_area_label": DEFAULT_RANKING.sharedAreaLabel,
      "file_issue.sweep.move": sweepSettings({}).move,
      "resolve_conflicts.hotspot_min_merges": DEFAULT_HOTSPOT_MIN_MERGES,
      "review.reviewer_poll_max_seconds": DEFAULT_REVIEWER_POLL_MAX_SECONDS,
      "repository.remote": DEFAULT_REMOTE,
      "review.scanner_apps": DEFAULT_SCANNER_APPS,
      "specs.body_section": DEFAULT_BODY_SECTION,
      "specs.verification_section": DEFAULT_VERIFICATION_SECTION,
      "routing.raise.reviews": parseRouting({}, parseWorkTypes({})).raise
        .reviews,
      "workspace.setup_timeout_minutes": DEFAULT_MINUTES,
      "verify.output_lines": DEFAULT_OUTPUT_LINES,
      "verify.timeout_minutes": DEFAULT_TIMEOUT_MINUTES,
      "verify.retention_days": DEFAULT_RETENTION_DAYS,
      "autonomy.level": DEFAULT_LEVEL,
      "dispatch.labels.enabled": DEFAULT_LABELS.enabled,
      "dispatch.labels.prefix": DEFAULT_LABELS.prefix,
      "dispatch.labels.only_labeled": DEFAULT_LABELS.onlyLabeled,
      "dispatch.adopt.enabled": false,
      "dispatch.adopt.trusted_automation": true,
      "dispatch.overlap.max_per_file": 4,
      "dispatch.overlap.file_rate": 0.5,
      "dispatch.overlap.area_rate": 0.2,
      "dispatch.overlap.unknown_cost": 0.5,
      "dispatch.overlap.expedite": ["urgent"],
      "dispatch.pool.allow_implicit_todo": false,
      "dispatch.reviewer_failures_before_escalation": 3,
    });
  });

  test("docs.promoted_statuses accepts what the docs skill accepts", () => {
    const problems = (statuses: unknown[]) =>
      checkConfig({ docs: { promoted_statuses: statuses } }, schema).map(
        (f) => f.message,
      );
    expect(problems(["approved", "active"])).toEqual([]);
    for (const bad of [
      ["two words"],
      [" active"],
      ["active\n"],
      ["active", "active"],
    ])
      expect(problems(bad).length).toBeGreaterThan(0);
  });

  test("accept a review bot as a login or a mapping with its markers", () => {
    const problems = (bots: unknown[]) =>
      checkConfig({ review: { bots } }, schema).map((f) => f.message);
    expect(
      problems(["a[bot]", { login: "b[bot]", chat_marker: "<!-- c -->" }]),
    ).toEqual([]);
    expect(problems([{ login: "b", override: true }]).join()).toContain(
      "unknown key override",
    );
    expect(problems([5]).join()).toContain("or a mapping");
  });

  test("accept the autonomy levels the resolver reads", () => {
    for (const path of ["autonomy.level", "autonomy.max_level"])
      expect(field(path)?.values).toEqual([...AUTONOMY_LEVELS]);
  });

  test("accept only integers the skills read exactly", () => {
    const problems = (value: number) =>
      checkConfig({ drive: { max_rounds: value } }, schema).map(
        (f) => f.message,
      );
    expect(problems(Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(problems(2 ** 53)).toEqual([
      "drive.max_rounds must be a whole number ≥ 1",
    ]);
  });

  test("bound the round ceiling and the wall-clock cap as the drive reads them", () => {
    expect(field("drive.max_total_rounds")?.min).toBe(1);
    expect(field("drive.max_total_rounds")?.max).toBe(MAX_TOTAL_ROUNDS_BOUND);
    expect(field("drive.max_wall_clock_hours")?.min).toBe(MIN_WALL_CLOCK_HOURS);
    const problems = (drive: Record<string, unknown>) =>
      checkConfig({ drive }, schema).map((f) => f.message);
    expect(
      problems({ max_total_rounds: 50, max_wall_clock_hours: 0.1 }),
    ).toEqual([]);
    expect(problems({ max_total_rounds: 51 }).join()).toContain(
      "drive.max_total_rounds",
    );
    expect(problems({ max_wall_clock_hours: 0 }).join()).toContain(
      "drive.max_wall_clock_hours",
    );
  });

  test("reject the drive.pass_args words the reading skill refuses, and accept the rest", () => {
    const fits = (word: string) => PASS_ARG_PATTERN.test(word);
    for (const refused of [
      ["--model", "opus"],
      ["--model=opus"],
      ["-p", "text"],
      ["--print"],
      ["--"],
    ]) {
      expect(refusedPassArgs(refused)).toBeDefined();
      expect(passArgsProblem(refused)).toBeDefined();
      expect(refused.every(fits)).toBe(false);
    }
    // The pattern cannot see an operand missing at the end of the list; the reading skill refuses it.
    expect(refusedPassArgs(["--permission-mode"])).toBeDefined();
    expect(passArgsProblem(["--permission-mode"])).toBeDefined();
    expect(fits("--permission-mode")).toBe(true);
    for (const accepted of [
      ["--permission-mode", "bypassPermissions"],
      ["--permission-mode=auto"],
      ["--modelish"],
    ]) {
      expect(refusedPassArgs(accepted)).toBeUndefined();
      expect(passArgsProblem(accepted)).toBeUndefined();
      expect(accepted.every(fits)).toBe(true);
    }
    expect(passArgsProblem("--verbose")).toContain("must be a list of words");
  });

  test("reject the drive.codex_pass_args words the reading skill refuses wherever they stand, and accept the rest", () => {
    expect(
      schema.fields.find((f) => f.path === "drive.codex_pass_args")?.items,
    ).toEqual({ type: "string", pattern: CODEX_PASS_ARG_PATTERN.source });
    const fits = (word: string) => CODEX_PASS_ARG_PATTERN.test(word);
    for (const word of [
      "--",
      "-",
      "--model",
      "--model=x",
      "-m",
      "-mx",
      "--image",
      "--image=a.png",
      "-i",
      "--config=model=x",
      "-cmodel=x",
      "--dangerously-bypass-approvals-and-sandbox",
    ]) {
      expect(fits(word)).toBe(false);
      expect(codexPassArgsProblem([word])).toBeDefined();
    }
    for (const accepted of [
      ["--dangerously-bypass-hook-trust"],
      ["--sandbox", "workspace-write"],
      ["-c", "model_reasoning_effort=high"],
    ]) {
      expect(accepted.every(fits)).toBe(true);
      expect(codexPassArgsProblem(accepted)).toBeUndefined();
    }
  });

  test("report a host's own field in a repository's file once, whatever its value", () => {
    const ids = (value: unknown) =>
      checkConfig({ drive: { pass_args: value } }, schema).map((f) => [
        f.id,
        f.severity,
      ]);
    for (const value of [[], null, "--verbose", ["--permission-mode", "auto"]])
      expect(ids(value)).toEqual([["user-only:drive.pass_args", "error"]]);
  });

  test("report as errors the nulls remoteName refuses, and other nulls as not set", () => {
    const severities = (config: Record<string, unknown>) =>
      checkConfig(config, schema).map((f) => [f.id, f.severity]);
    expect(severities({ repository: null })).toEqual([
      ["null:repository", "error"],
    ]);
    expect(severities({ repository: { remote: null } })).toEqual([
      ["null:repository.remote", "error"],
    ]);
    expect(severities({ repository: { base_branch: null } })).toEqual([
      ["null:repository.base_branch", "info"],
    ]);
    expect(severities({ drive: null })).toEqual([["null:drive", "error"]]);
    expect(severities({ routing: { model_tiers: null } })).toEqual([
      ["null:routing.model_tiers", "error"],
    ]);
    expect(severities({ routing: { stages: null } })).toEqual([
      ["null:routing.stages", "error"],
    ]);
    expect(severities({ review: null })).toEqual([]);
  });

  test("bound an integer from above where its reader does", () => {
    const problems = (value: number) =>
      checkConfig({ verify: { timeout_minutes: value } }, schema).map(
        (f) => f.message,
      );
    expect(field("verify.timeout_minutes")?.max).toBe(MAX_TIMEOUT_MINUTES);
    expect(field("workspace.setup_timeout_minutes")?.max).toBe(MOST_MINUTES);
    expect(DEFAULT_SETUP_TIMEOUT_SEC).toBe(DEFAULT_MINUTES * 60);
    expect(problems(MAX_TIMEOUT_MINUTES)).toEqual([]);
    expect(problems(MAX_TIMEOUT_MINUTES + 1)).toEqual([
      `verify.timeout_minutes must be a whole number ≥ 1 and ≤ ${MAX_TIMEOUT_MINUTES}`,
    ]);
  });

  test("check the shape of subagent routing", () => {
    const ids = (subagents: unknown) =>
      checkConfig({ routing: { subagents } }, schema).map((f) => f.id);
    expect(ids({ scout: { codex: "simple" } })).toEqual([]);
    expect(ids({ scout: { codex: 42 } })).toContain("type:routing.subagents");
    expect(ids(null)).toEqual(["null:routing.subagents"]);
  });

  test("accept the churn rounds the brake accepts: 0 or its range, never the hole", () => {
    const accepted = (value: number) =>
      checkConfig({ drive: { churn_rounds: value } }, schema).length === 0;
    expect(field("drive.churn_rounds")?.min).toBe(0);
    expect(field("drive.churn_rounds")?.max).toBe(MAX_CHURN_ROUNDS);
    expect(accepted(0)).toBe(true);
    expect(accepted(MIN_CHURN_ROUNDS - 1)).toBe(false);
    expect(accepted(MIN_CHURN_ROUNDS)).toBe(true);
    expect(accepted(MAX_CHURN_ROUNDS)).toBe(true);
    expect(accepted(MAX_CHURN_ROUNDS + 1)).toBe(false);
  });

  test("refuse the batch-key labels the deferral helper refuses", () => {
    const itemPattern = (path: string) => {
      const items = field(path)?.items;
      return typeof items === "object" && "pattern" in items
        ? items.pattern
        : undefined;
    };
    expect(field("review.repo_label")?.pattern).toBe(
      SAFE_KEY_COMPONENT_PATTERN,
    );
    expect(itemPattern("review.taxonomy.repos")).toBe(
      SAFE_KEY_COMPONENT_PATTERN,
    );
    expect(itemPattern("review.taxonomy.types")).toBe(
      SAFE_KEY_COMPONENT_PATTERN,
    );
    const messages = checkConfig(
      {
        review: {
          repo_label: "my repo",
          taxonomy: { types: ["bug", "tech debt"], repos: ["web"] },
        },
      },
      schema,
    ).map((f) => f.message);
    expect(messages.some((m) => m.startsWith("review.repo_label"))).toBe(true);
    expect(messages).toContain(
      `review.taxonomy.types entry 2 must match ${SAFE_KEY_COMPONENT_PATTERN}`,
    );
    expect(messages.some((m) => m.startsWith("review.taxonomy.repos"))).toBe(
      false,
    );
  });

  test("read the fields the schema lists in their strict maps", () => {
    const pullRequestKeys = new Set(
      under("pull_requests").map((key) => key.split(".")[0]),
    );
    expect([...pullRequestKeys].sort()).toEqual([...KNOWN_KEYS].sort());
    expect(under("issue_tracker.labels").sort()).toEqual(
      [...LABEL_KEYS].sort(),
    );
    expect(under("specs").sort()).toEqual([...SPECS_FIELDS].sort());
    expect(under("work_batch.ranking").sort()).toEqual(
      [...RANKING_FIELDS].sort(),
    );
    expect(
      [
        ...new Set(under("work_batch").map((path) => path.split(".")[0])),
      ].sort(),
    ).toEqual([...WORK_BATCH_FIELDS].sort());
    for (const prefix of schema.strict)
      expect([
        prefix,
        schema.fields.some(
          (f) => f.path === prefix || f.path.startsWith(`${prefix}.`),
        ),
      ]).toEqual([prefix, true]);
  });

  test("exist under the names the schema gives as readers", () => {
    const readerFile = (skill: string): string => {
      if (skill === "gc" || skill === "dispatch")
        return join(repoRoot, "packages", "harness", "src", "main.ts");
      if (skill === "evidence") return join(plugin, "shared", "evidence.ts");
      if (skill === "jig-gates")
        return join(repoRoot, "scripts", "dispatch-gates.ts");
      return join(plugin, "skills", skill, "SKILL.md");
    };
    for (const f of schema.fields)
      for (const skill of f.read_by)
        expect([f.path, skill, existsSync(readerFile(skill))]).toEqual([
          f.path,
          skill,
          true,
        ]);
  });
});

test("Jig's own configuration fits", () => {
  const run = runScript("config-fit.ts", ["--offline", "--json"], repoRoot);
  const report = JSON.parse(run.out) as {
    findings: { id: string; severity: string }[];
  };
  // A checkout behind origin/main says where this clone stands, not whether
  // the configuration fits; it holds on any branch the moment main moves.
  expect(
    report.findings.filter(
      (f) =>
        (f.severity === "error" || f.severity === "warning") &&
        f.id !== "fact:behind-integration-branch",
    ),
  ).toEqual([]);
  expect(run.code).toBe(0);
});

test("workspace_name is retired: a file that keeps it gets only a notice", () => {
  const findings = checkConfig(
    { workspace_name: { template: "{id} {status} {title}", statuses: {} } },
    schema,
  );
  expect(findings.map((f) => [f.id, f.severity])).toEqual([
    ["retired:workspace_name", "info"],
  ]);
});

test("pull_requests.publish.protected_paths is a repository-only list of globs", () => {
  expect(field("pull_requests.publish.protected_paths")).toMatchObject({
    type: "list",
    items: "string",
    repository_only: true,
    read_by: ["dispatch"],
  });
  expect(
    checkConfig(
      { pull_requests: { publish: { protected_paths: ["scripts/ci/**"] } } },
      schema,
    ),
  ).toEqual([]);
  expect(
    checkConfig(
      { pull_requests: { publish: { protected_paths: "scripts/ci/**" } } },
      schema,
    ).map((f) => `${f.id}:${f.severity}`),
  ).toEqual(["type:pull_requests.publish.protected_paths:error"]);
  expect(
    checkConfig(
      { pull_requests: { publish: { protected_path: ["scripts/ci/**"] } } },
      schema,
    ).map((f) => `${f.id}:${f.severity}`),
  ).toEqual(["unknown:pull_requests.publish.protected_path:error"]);
  for (const [config, expected] of [
    [{ pull_requests: null }, "null:pull_requests:error"],
    [{ pull_requests: { publish: null } }, "null:pull_requests.publish:error"],
    [
      { pull_requests: { publish: { protected_paths: null } } },
      "null:pull_requests.publish.protected_paths:error",
    ],
  ] as const) {
    expect(
      checkConfig(config, schema).map((f) => `${f.id}:${f.severity}`),
    ).toEqual([expected]);
  }
  expect([...PULL_REQUEST_KEYS].sort()).toEqual([...KNOWN_KEYS].sort());
});

test("dispatch.person accepts only usable recipient logins", () => {
  const pattern = field("dispatch.person")?.pattern;
  expect(pattern).toBeDefined();
  if (pattern === undefined) throw new Error("missing dispatch.person pattern");
  const login = new RegExp(pattern);
  for (const value of ["maintainer", "review-bot[bot]", "mona_acme"])
    expect(login.test(value)).toBe(true);
  for (const value of ["not a login", "@person", "mona--lisa", "", "mona-"])
    expect(login.test(value)).toBe(false);
});
