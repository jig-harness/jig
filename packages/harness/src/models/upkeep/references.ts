// Scope: read the shipped and installation profiles, model families and an
// optional dispatcher settings file. Only model identity leaves this reader.
import { harnessNamed } from "../../../../../plugin/shared/agent-harness/index.ts";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../../../../plugin/shared/agent-harness/port.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  familiesOf,
  familyOf,
} from "../../../../../plugin/shared/model-families.ts";
import { ok, type Outcome, refuse } from "../../refusal.ts";
import { JigError } from "../../../../../plugin/shared/outcome.ts";
import { readBoundedText } from "../../shared/driver-report.ts";
import { toolFor } from "../../tools.ts";
import { type Profiles, readProfiles } from "../catalog.ts";
import { installedProfiles, shippedFile } from "../profiles.ts";
import { type ModelReference, modelKey } from "./check.ts";
import { MODEL_ID } from "./publishers.ts";

function profileReferences(profiles: Profiles): ModelReference[] {
  return Object.values(profiles).flatMap(({ maker, suppliers }) =>
    Object.entries(suppliers).flatMap(([supplier, { ids }]) =>
      ids.map((model) => ({ maker, supplier, model })),
    ),
  );
}

const DIRECT = {
  [CLAUDE_CODE_RUNTIME]: { maker: "Anthropic", supplier: "anthropic" },
  [CODEX_RUNTIME]: { maker: "OpenAI", supplier: CODEX_RUNTIME },
  antigravity: { maker: "Google", supplier: "google" },
} as const;

function direct(kind: string): Omit<ModelReference, "model"> | undefined {
  return Object.hasOwn(DIRECT, kind)
    ? DIRECT[kind as keyof typeof DIRECT]
    : undefined;
}

function familyReferences(): ModelReference[] {
  return Object.entries(DIRECT).flatMap(([kind, source]) =>
    (familiesOf(kind)?.families ?? []).flatMap((family) =>
      [
        family.model,
        ...(family.legacyModels ?? []),
        ...(family.newerModels ?? []),
      ].map((model) => ({ ...source, model })),
    ),
  );
}

function runnerSupplier(
  row: Readonly<Record<string, unknown>>,
  kind: string,
  model: string,
): string | undefined {
  if (kind === "opencode") {
    const slash = model.indexOf("/");
    return slash > 0 ? model.slice(0, slash) : undefined;
  }
  if (row.supplier !== undefined)
    return typeof row.supplier === "string" &&
      /^[a-z0-9][a-z0-9 .-]{0,62}$/i.test(row.supplier)
      ? row.supplier
      : undefined;
  // A custom endpoint's bare model ID is insufficient to identify its maker.
  return row.baseUrl === undefined ? direct(kind)?.supplier : undefined;
}

function runnerReference(
  row: unknown,
  references: readonly ModelReference[],
): ModelReference[] {
  if (
    !isRecord(row) ||
    typeof row.kind !== "string" ||
    typeof row.model !== "string"
  )
    throw new JigError(
      "invalid-request",
      "runner entries need a kind and a model ID",
    );

  const kind = harnessNamed(row.kind)?.runtime ?? row.kind;
  const rawModel =
    kind === "opencode" ? (row.model.split("#")[0] ?? "") : row.model;
  const model = familyOf(kind, rawModel)?.model ?? rawModel;
  if (!MODEL_ID.test(model))
    throw new JigError(
      "invalid-request",
      "runner settings contain an invalid model ID",
    );
  const supplier = runnerSupplier(row, kind, model);
  const known = references.filter(
    (ref) => ref.model === model && ref.supplier === supplier,
  );
  if (known.length > 0) return known;
  const source = direct(kind);
  const maker = source?.supplier === supplier ? source?.maker : undefined;
  return [
    { maker: maker ?? "Unknown", supplier: supplier ?? "unknown", model },
  ];
}

function configuredReferences(
  file: string,
  known: readonly ModelReference[],
): ModelReference[] {
  const text = readBoundedText(file, 1024 * 1024);
  if (text === null)
    throw new JigError(
      "invalid-request",
      "runner settings could not be read within 1 MiB",
    );
  const decoded: unknown = JSON.parse(text);
  if (isRecord(decoded) && Array.isArray(decoded.runners))
    return decoded.runners.flatMap((row) => runnerReference(row, known));
  if (
    isRecord(decoded) &&
    isRecord(decoded.execution) &&
    typeof decoded.execution.model === "string"
  ) {
    const kind = toolFor(decoded.execution.model) ?? "unknown";
    return runnerReference({ ...decoded.execution, kind }, known);
  }
  throw new JigError(
    "invalid-request",
    "runner settings need a runners list or an execution model",
  );
}

export function modelReferences(
  home: string,
  runnersFile?: string,
): Outcome<ModelReference[]> {
  const installed = installedProfiles(home);
  if (!installed.ok) return refuse("invalid-request", installed.failure.reason);
  const base = readProfiles(shippedFile, undefined);
  if (!base.ok) return refuse("invalid-request", base.failure.reason);
  try {
    const known = [
      ...profileReferences(base.value),
      ...profileReferences(installed.value),
      ...familyReferences(),
    ];
    const configured =
      runnersFile === undefined ? [] : configuredReferences(runnersFile, known);
    return ok([
      ...new Map(
        [...known, ...configured].map((item) => [modelKey(item), item]),
      ).values(),
    ]);
  } catch (error) {
    return refuse(
      "invalid-request",
      error instanceof SyntaxError
        ? "runner settings are not valid JSON"
        : error instanceof JigError
          ? error.message
          : "runner settings could not be read",
    );
  }
}
