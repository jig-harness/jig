import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCatalogOperations, sha256 } from "./catalog-ops.ts";
import {
  type HubModelIndex,
  indexShapeProblems,
  type OperationEntry,
} from "./index-types.ts";
import { INDEX_PATH, matrixRisks } from "./static-check.ts";

export interface LoadedIndex {
  readonly index?: HubModelIndex;
  readonly problems: readonly string[];
}

/** Read and shape-check the index. */
export function loadIndex(root: string): LoadedIndex {
  const path = join(root, INDEX_PATH);
  if (!existsSync(path)) return { problems: [`${INDEX_PATH} does not exist`] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return {
      problems: [
        `${INDEX_PATH} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const problems = indexShapeProblems(parsed);
  return problems.length === 0
    ? { index: parsed as HubModelIndex, problems }
    : { problems };
}

export interface Refresh {
  readonly index: HubModelIndex;
  readonly refusals: readonly string[];
}

function modelDigests(root: string, index: HubModelIndex): Map<string, string> {
  const digests = new Map<string, string>();
  for (const rule of index.rules) {
    const path = join(root, rule.model.path);
    if (existsSync(path))
      digests.set(rule.id, sha256(readFileSync(path, "utf8")));
  }
  return digests;
}

function refreshOperation(
  entry: OperationEntry,
  fresh: ReturnType<typeof readCatalogOperations>[number],
  risk: string | undefined,
  changedRules: ReadonlySet<string>,
  unchanged: ReadonlyMap<string, string>,
  refusals: string[],
): OperationEntry {
  const next = {
    ...entry,
    kind: fresh.kind,
    version: fresh.version,
    spec: fresh.spec,
    specSha256: fresh.specSha256,
    risk: risk ?? entry.risk,
  };
  if (entry.specSha256 === fresh.specSha256 && entry.spec === fresh.spec)
    return next;
  const modelMoved = entry.rules.some((id) => changedRules.has(id));
  if (modelMoved) {
    const { unchangedReason: _dropped, ...rest } = next;
    return rest;
  }
  const reason = unchanged.get(entry.id);
  if (reason === undefined || reason === "") {
    refusals.push(
      `${entry.id}: its catalog section changed but no model did; pass --unchanged ${entry.id}="<why the models stay as they are>"`,
    );
    return entry;
  }
  return { ...next, unchangedReason: reason };
}

/** The index with every digest recomputed. A changed specification must come
    with a changed model or a recorded reason the models stay as they are. */
export function refreshIndex(
  root: string,
  index: HubModelIndex,
  unchanged: ReadonlyMap<string, string>,
): Refresh {
  const refusals: string[] = [];
  const digests = modelDigests(root, index);
  const changedRules = new Set(
    index.rules
      .filter(
        (r) =>
          digests.get(r.id) !== undefined &&
          digests.get(r.id) !== r.model.sha256,
      )
      .map((r) => r.id),
  );
  const rules = index.rules.map((r) => ({
    ...r,
    model: { ...r.model, sha256: digests.get(r.id) ?? r.model.sha256 },
  }));
  const catalog = new Map(readCatalogOperations(root).map((op) => [op.id, op]));
  const risks = matrixRisks(root);
  const operations = index.operations.map((entry) => {
    const fresh = catalog.get(entry.id);
    if (fresh === undefined) return entry;
    return refreshOperation(
      entry,
      fresh,
      risks.get(entry.id),
      changedRules,
      unchanged,
      refusals,
    );
  });
  return { index: { ...index, rules, operations }, refusals };
}

/** The index as committed: two-space JSON and a final newline. */
export function formatIndex(index: HubModelIndex): string {
  return `${JSON.stringify(index, null, 2)}\n`;
}

export function writeIndex(root: string, index: HubModelIndex): void {
  writeFileSync(join(root, INDEX_PATH), formatIndex(index));
}
