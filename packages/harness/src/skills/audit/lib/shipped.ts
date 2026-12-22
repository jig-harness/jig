// Scope: the audit's criteria, profiles and configuration schema, held as text:
// the standalone harness runs where the plugin's files are not on disk. Each is
// named by its path in the plugin, which is the one place it is edited.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SKILL_PLUGIN_ROOT } from "../../../../../../plugin/shared/skill-plugin-root.ts";
import { attempt } from "../../../../../../plugin/shared/outcome.ts";
import { incompatible, type Refusal } from "../../../refusal.ts";
import { installedPlugin } from "../../plugin-skills.ts";
import m0 from "../../../../../../plugin/skills/audit/criteria/M0-instruction-architecture.yaml" with {
  type: "text",
};
import m1 from "../../../../../../plugin/skills/audit/criteria/M1-gates-enforcement-ladder.yaml" with {
  type: "text",
};
import m2 from "../../../../../../plugin/skills/audit/criteria/M2-generated-artifact-freshness.yaml" with {
  type: "text",
};
import m3 from "../../../../../../plugin/skills/audit/criteria/M3-change-area-catalog.yaml" with {
  type: "text",
};
import m4 from "../../../../../../plugin/skills/audit/criteria/M4-docs-governance.yaml" with {
  type: "text",
};
import m5 from "../../../../../../plugin/skills/audit/criteria/M5-adr-practice.yaml" with {
  type: "text",
};
import m6 from "../../../../../../plugin/skills/audit/criteria/M6-feature-delivery-pipeline.yaml" with {
  type: "text",
};
import m7 from "../../../../../../plugin/skills/audit/criteria/M7-pr-lifecycle-review.yaml" with {
  type: "text",
};
import m8 from "../../../../../../plugin/skills/audit/criteria/M8-learning-loop.yaml" with {
  type: "text",
};
import m9 from "../../../../../../plugin/skills/audit/criteria/M9-tasks-memory.yaml" with {
  type: "text",
};
import m10 from "../../../../../../plugin/skills/audit/criteria/M10-environments-deploy.yaml" with {
  type: "text",
};
import m11 from "../../../../../../plugin/skills/audit/criteria/M11-process-observability.yaml" with {
  type: "text",
};
import m12 from "../../../../../../plugin/skills/audit/criteria/M12-parallel-agent-ergonomics.yaml" with {
  type: "text",
};
import m13 from "../../../../../../plugin/skills/audit/criteria/M13-pipeline-economy.yaml" with {
  type: "text",
};
import m14 from "../../../../../../plugin/skills/audit/criteria/M14-testing-strategy.yaml" with {
  type: "text",
};
import m15 from "../../../../../../plugin/skills/audit/criteria/M15-contracts-errors.yaml" with {
  type: "text",
};
import m16 from "../../../../../../plugin/skills/audit/criteria/M16-releases-versions.yaml" with {
  type: "text",
};
import schema from "../../../../../../plugin/skills/audit/config-schema.yaml" with {
  type: "text",
};
import profiles from "../../../../../../plugin/skills/audit/profiles.yaml" with {
  type: "text",
};

/** A file of the plugin's `audit` skill. */
export interface Shipped {
  /** Its path in the plugin. */
  readonly file: string;
  readonly text: string;
}

const shipped = (path: string, text: string): Shipped => ({
  file: `skills/audit/${path}`,
  text,
});

/** Every module's criteria file, in module order. */
export const CRITERIA: readonly Shipped[] = [
  shipped("criteria/M0-instruction-architecture.yaml", m0),
  shipped("criteria/M1-gates-enforcement-ladder.yaml", m1),
  shipped("criteria/M2-generated-artifact-freshness.yaml", m2),
  shipped("criteria/M3-change-area-catalog.yaml", m3),
  shipped("criteria/M4-docs-governance.yaml", m4),
  shipped("criteria/M5-adr-practice.yaml", m5),
  shipped("criteria/M6-feature-delivery-pipeline.yaml", m6),
  shipped("criteria/M7-pr-lifecycle-review.yaml", m7),
  shipped("criteria/M8-learning-loop.yaml", m8),
  shipped("criteria/M9-tasks-memory.yaml", m9),
  shipped("criteria/M10-environments-deploy.yaml", m10),
  shipped("criteria/M11-process-observability.yaml", m11),
  shipped("criteria/M12-parallel-agent-ergonomics.yaml", m12),
  shipped("criteria/M13-pipeline-economy.yaml", m13),
  shipped("criteria/M14-testing-strategy.yaml", m14),
  shipped("criteria/M15-contracts-errors.yaml", m15),
  shipped("criteria/M16-releases-versions.yaml", m16),
];

export const CONFIG_SCHEMA = shipped("config-schema.yaml", schema);
export const PROFILES = shipped("profiles.yaml", profiles);

/** A launcher invocation must use the audit data packaged with its plugin. */
export function auditDataProblem(): Refusal | undefined {
  if (!process.env[SKILL_PLUGIN_ROOT]) return undefined;
  const plugin = installedPlugin();
  if (!plugin.ok) return plugin;
  const criteria = attempt("missing", "criteria", () =>
    readdirSync(join(plugin.value, "skills/audit/criteria")).filter((name) =>
      /^M\d+.*\.yaml$/.test(name),
    ),
  );
  const embedded = new Set(CRITERIA.map(({ file }) => basename(file)));
  if (
    !criteria.ok ||
    criteria.value.length !== embedded.size ||
    criteria.value.some((name) => !embedded.has(name))
  )
    return incompatible(
      "audit criteria files differ; install the harness built for this plugin",
    );
  for (const { file, text } of [...CRITERIA, CONFIG_SCHEMA, PROFILES]) {
    const current = attempt("missing", file, () =>
      readFileSync(join(plugin.value, file), "utf8"),
    );
    if (!current.ok || current.value !== text)
      return incompatible(
        `audit data differs at ${file}; install the harness built for this plugin`,
      );
  }
  return undefined;
}
