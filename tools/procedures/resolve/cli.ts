#!/usr/bin/env bun
/**
 * Offline CLI for resolving pinned/inline procedures and previewing verified
 * local Jig Exchange packages.
 */
import { cli, strictOptions } from "../../../lib/cli.ts";
import { ExitError, USAGE_EXIT } from "../../../plugin/shared/cli.ts";
import { failureFields } from "../../../plugin/shared/errors.ts";
import { log, logEnabled } from "../../../plugin/shared/log.ts";
import { readRegularFileNoFollow } from "./paths.ts";
import {
  previewCatalogProcedure,
  previewStudyInstance,
  renderPreviewMarkdown,
} from "./preview.ts";
import { resolveStudyProcedures } from "./resolve.ts";
import type {
  LocalCatalogSource,
  ResolvedProcedure,
  ResolveFailure,
} from "./types.ts";
import { MAX_YAML_BYTES } from "./yaml.ts";

const USAGE =
  "usage: bun tools/procedures/resolve/cli.ts <resolve|preview> ...";

function usageError(message: string, cause?: unknown): never {
  throw new ExitError(
    USAGE_EXIT,
    `${message}\n${USAGE}`,
    cause === undefined ? undefined : { cause },
  );
}

function failRefusal(failure: ResolveFailure): number {
  process.stderr.write(
    `${JSON.stringify({
      code: failure.code,
      reason: failure.reason,
      ...(failure.field === undefined ? {} : { field: failure.field }),
      ...(failure.location === undefined ? {} : { location: failure.location }),
    })}\n`,
  );
  if (failure.cause !== undefined && logEnabled("debug")) {
    log.debug("cause", failureFields(failure.cause));
  }
  return 1;
}

function parseCatalogFlags(values: readonly string[]): LocalCatalogSource[] {
  return values.map((item) => {
    const eq = item.indexOf("=");
    if (eq <= 0 || eq === item.length - 1) {
      usageError(
        `--catalog expects <repository>=<gitDir>, got ${JSON.stringify(item)}`,
      );
    }
    return { repository: item.slice(0, eq), gitDir: item.slice(eq + 1) };
  });
}

function readEvidenceFile(path: string | undefined): readonly unknown[] {
  if (path === undefined) return [];
  const bytes = readRegularFileNoFollow(
    path,
    "--evidence",
    path,
    MAX_YAML_BYTES,
  );
  if (!bytes.ok) {
    const cause = bytes.failure.cause;
    if (cause !== undefined && logEnabled("debug")) {
      log.debug("cause", failureFields(cause));
    }
    const detail = cause instanceof Error ? `: ${cause.message}` : "";
    usageError(`${bytes.failure.reason}${detail}`, cause);
  }
  let raw: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value);
    raw = JSON.parse(text);
  } catch (error) {
    usageError(
      `could not read --evidence JSON: ${error instanceof Error ? error.message : String(error)}`,
      error,
    );
  }
  if (!Array.isArray(raw)) {
    usageError("--evidence file must contain a JSON array");
  }
  return raw;
}

function summarizeResolved(resolved: ResolvedProcedure) {
  return {
    id: resolved.id,
    repository: resolved.repository,
    requested: resolved.requested,
    capabilities: resolved.capabilities,
    provenance: resolved.provenance,
    discovery: resolved.discovery,
  };
}

async function runResolve(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: {
        study: { type: "string" },
        repository: { type: "string" },
        catalog: { type: "string", multiple: true },
      },
    },
    USAGE,
  );
  if (!values.study || !values.repository) {
    usageError("resolve requires --study <path> and --repository <owner/name>");
  }
  const result = await resolveStudyProcedures({
    studyFile: values.study,
    repository: values.repository,
    catalogs: parseCatalogFlags(values.catalog ?? []),
  });
  if (!result.ok) return failRefusal(result.failure);
  process.stdout.write(
    `${JSON.stringify({ instances: result.value.map(summarizeResolved) }, null, 2)}\n`,
  );
  return 0;
}

interface PreviewCliValues {
  study?: string;
  instance?: string;
  repository?: string;
  catalog?: string[];
  "catalog-dir"?: string;
  revision?: string;
  name?: string;
  format?: string;
  "profile-digest"?: string;
  evidence?: string;
}

async function executePreview(
  values: PreviewCliValues,
  evidence: readonly unknown[],
) {
  if (values.study !== undefined) {
    if (!values.repository || !values.instance) {
      usageError("preview --study requires --repository and --instance");
    }
    return previewStudyInstance({
      studyFile: values.study,
      repository: values.repository,
      instanceId: values.instance,
      catalogs: parseCatalogFlags(values.catalog ?? []),
      evidence,
      expectedProfileDigest: values["profile-digest"] ?? null,
    });
  }
  const gitDir = values["catalog-dir"];
  if (!gitDir || !values.repository || !values.revision || !values.name) {
    usageError(
      "preview requires --study --repository --instance, or --catalog-dir --repository --revision --name",
    );
  }
  return previewCatalogProcedure({
    gitDir,
    catalogRepository: values.repository,
    revision: values.revision,
    qualifiedName: values.name,
    evidence,
    expectedProfileDigest: values["profile-digest"] ?? null,
  });
}

async function runPreview(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: {
        study: { type: "string" },
        instance: { type: "string" },
        repository: { type: "string" },
        catalog: { type: "string", multiple: true },
        "catalog-dir": { type: "string" },
        revision: { type: "string" },
        name: { type: "string" },
        format: { type: "string", default: "json" },
        "profile-digest": { type: "string" },
        evidence: { type: "string" },
      },
    },
    USAGE,
  );
  const format = values.format ?? "json";
  if (format !== "json" && format !== "markdown") {
    usageError("--format must be json or markdown");
  }
  const result = await executePreview(
    values,
    readEvidenceFile(values.evidence),
  );
  if (!result.ok) return failRefusal(result.failure);
  const output =
    format === "markdown"
      ? renderPreviewMarkdown(result.value)
      : `${JSON.stringify(result.value, null, 2)}\n`;
  process.stdout.write(output);
  return 0;
}

async function run(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "resolve") return runResolve(rest);
  if (command === "preview") return runPreview(rest);
  usageError("expected subcommand resolve or preview");
}

if (import.meta.main) cli(() => run(process.argv.slice(2)));
