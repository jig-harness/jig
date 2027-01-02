// Multi-product whole-changelog lint: runs the format rules on every product's
// changelog with its own tag prefix and version source.
import type { Resolved } from "../../../../../plugin/shared/changelog/config.ts";
import { ChangelogError } from "../../../../../plugin/shared/changelog/errors.ts";
import type { FormatId } from "../../../../../plugin/shared/changelog/formats.ts";
import type { FileReader } from "../../../../../plugin/shared/changelog/versions.ts";
import { banner } from "../../shared/changelog/banner.ts";
import { pluginVersion } from "../../shared/plugin-version.ts";
import {
  type Changelog,
  type Coverage,
  type Finding,
  readChangelog,
} from "./lint-structure.ts";

export interface LintHelpers {
  coverageOfResolved: (
    resolved: Pick<Resolved, "root" | "tagPrefix" | "version" | "format">,
    read: FileReader,
    changelog: string,
  ) => { coverage: Coverage; unchecked: string | null };
  rules: Record<
    FormatId,
    (changelog: Changelog, coverage: Coverage) => Finding[]
  >;
}

export interface ProductLintResult {
  format: FormatId;
  file: string;
  findings: Finding[];
  unchecked: string | null;
}

export interface MultiLintResult {
  plugin: string | null;
  configured: true;
  products: Record<string, ProductLintResult>;
  findings: Finding[];
  unchecked: string | null;
}

export function lintMulti(
  resolved: Resolved,
  read: FileReader,
  helpers: LintHelpers,
): MultiLintResult {
  const products: Record<string, ProductLintResult> = {};
  const allFindings: Finding[] = [];
  const uncheckedReasons: string[] = [];

  for (const product of resolved.products ?? []) {
    const text = read(product.changelog);
    if (text === null)
      throw new ChangelogError(
        `changelog.products.${product.name}.file: ${product.changelog} does not exist`,
      );
    const { coverage, unchecked } = helpers.coverageOfResolved(
      product,
      read,
      text,
    );
    const findings = helpers.rules[product.format.id](
      readChangelog(product.changelog, text),
      coverage,
    );
    products[product.name] = {
      format: product.format.id,
      file: product.changelog,
      findings,
      unchecked,
    };
    allFindings.push(...findings);
    if (unchecked) uncheckedReasons.push(`${product.name}: ${unchecked}`);
  }

  return {
    plugin: pluginVersion(),
    configured: true,
    products,
    findings: allFindings,
    unchecked: uncheckedReasons.length ? uncheckedReasons.join("; ") : null,
  };
}

export function reportMultiLint(result: MultiLintResult): void {
  console.log(banner("lint"));
  for (const [name, p] of Object.entries(result.products)) {
    for (const f of p.findings)
      console.error(
        `${f.file}:${f.line}: [${f.rule}] ${f.problem}\n  fix: ${f.remedy}`,
      );
    if (p.unchecked)
      console.error(
        `product ${name}: release coverage not checked ${p.unchecked}`,
      );
    console.log(
      p.findings.length
        ? `changelog lint (${name}): ${p.findings.length} finding(s) in ${p.file}`
        : `changelog lint (${name}): OK — ${p.file}${p.unchecked ? ", release coverage aside" : ""}`,
    );
  }
}
