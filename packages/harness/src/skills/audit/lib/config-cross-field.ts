// Scope: configuration-fit rules that tie two fields together, which a
// per-field check cannot see.
import { isMapping } from "../../../../../../plugin/shared/config-layers.ts";
import { at, type Finding } from "./schema.ts";

/**
 * A `work_batch` section without `sizes`: work-batch then knows only the
 * batchable sizes and `review.taxonomy.sizes`, so a larger size label the
 * repository never lists is not recognised beside a batchable one.
 */
export function workBatchSizesFindings(
  config: Readonly<Record<string, unknown>>,
): Finding[] {
  if (at(config, "work_batch") === undefined) return [];
  // A null `sizes` reads as unset, so it leaves the same gap.
  if (at(config, "work_batch.sizes") != null) return [];
  return [
    {
      id: "rule:work_batch.sizes",
      severity: "warning",
      message:
        "work_batch is configured without work_batch.sizes: list every size label, batchable or not, or an issue carrying a batchable size beside an unlisted larger one is batched, and no labelling gaps are reported",
    },
  ];
}

/**
 * A pickup's test database needs both its major and its connection variables,
 * and the protocol carries at most eight variable names.
 */
export function testPostgresFindings(
  config: Readonly<Record<string, unknown>>,
): Finding[] {
  const section = at(config, "dispatch.test_postgres");
  if (section === undefined) return [];
  if (section === null)
    return [
      {
        id: "rule:dispatch.test_postgres",
        severity: "error",
        message:
          "dispatch.test_postgres cannot be null; omit the section or set both major and url_env",
      },
    ];
  if (!isMapping(section)) return [];
  const major = Object.hasOwn(section, "major") ? section.major : undefined;
  const urlEnv = Object.hasOwn(section, "url_env")
    ? section.url_env
    : undefined;
  const findings: Finding[] = [];
  const missing = [
    ...(major == null ? ["major"] : []),
    ...(urlEnv == null ? ["url_env"] : []),
  ];
  if (missing.length > 0)
    findings.push({
      id: "rule:dispatch.test_postgres",
      severity: "error",
      message: `dispatch.test_postgres needs both major and url_env; ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing`,
    });
  if (Array.isArray(urlEnv) && urlEnv.length > 8)
    findings.push({
      id: "rule:dispatch.test_postgres.url_env",
      severity: "error",
      message: `dispatch.test_postgres.url_env holds ${urlEnv.length} names; the protocol carries at most 8`,
    });
  return findings;
}
