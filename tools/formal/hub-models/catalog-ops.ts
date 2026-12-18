import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One catalog operation as the index needs it: identity, version and the
    digest of the section that specifies it. */
export interface CatalogOperation {
  readonly id: string;
  readonly kind: string;
  readonly version: number;
  /** The catalog file holding the operation's section, repository-relative. */
  readonly spec: string;
  /** SHA-256 of the section text (heading to the next heading). */
  readonly specSha256: string;
}

const PROTOCOL_DIR = "design/hub-protocol";
const HEADING =
  /^### `(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})` — `([^`]+)` \(`v: (\d+)`\)[^\n]*$/gm;

export const sha256 = (text: string | Uint8Array): string =>
  createHash("sha256").update(text).digest("hex");

function catalogFiles(root: string): string[] {
  return readdirSync(join(root, PROTOCOL_DIR))
    .filter((name) => /^catalog-.+\.md$/.test(name))
    .sort();
}

/** Every operation specified in the catalog's sub-catalog files. */
export function readCatalogOperations(root: string): CatalogOperation[] {
  const operations: CatalogOperation[] = [];
  for (const name of catalogFiles(root)) {
    const spec = `${PROTOCOL_DIR}/${name}`;
    const text = readFileSync(join(root, spec), "utf8");
    const matches = [...text.matchAll(HEADING)];
    matches.forEach((match, at) => {
      const [, id, kind, version] = match;
      if (id === undefined || kind === undefined || version === undefined)
        return;
      const start = match.index ?? 0;
      const end = matches[at + 1]?.index ?? text.length;
      operations.push({
        id,
        kind,
        version: Number(version),
        spec,
        specSha256: sha256(text.slice(start, end).trimEnd()),
      });
    });
  }
  return operations.sort((a, b) => a.id.localeCompare(b.id));
}

const REGISTRY = `${PROTOCOL_DIR}/schemas/registry.json`;
const ANY_OP_HEADING = /^[ \t]*#{2,4}\s+`?OP-[A-Z]+-\d+/gm;

function headingProblems(root: string): string[] {
  const problems: string[] = [];
  let headings = 0;
  for (const name of catalogFiles(root)) {
    const text = readFileSync(join(root, PROTOCOL_DIR, name), "utf8");
    headings += [...text.matchAll(ANY_OP_HEADING)].length;
  }
  const operations = readCatalogOperations(root);
  if (headings !== operations.length)
    problems.push(
      `${headings - operations.length} operation heading(s) in the catalog files do not match the heading form the checker reads, so they are outside the inventory`,
    );
  const seen = new Set<string>();
  for (const op of operations) {
    if (seen.has(op.id))
      problems.push(`the catalog specifies ${op.id} more than once`);
    seen.add(op.id);
  }
  return problems;
}

/** The registry's operations by id with their kind, or why it cannot be read.
    An entry that is not an object with a string `opId` and `kind`, and an
    operation listed twice, are problems rather than silent omissions. */
function registryKinds(
  root: string,
): { kinds: Map<string, string>; problems: string[] } | string {
  let registry: unknown;
  try {
    registry = JSON.parse(readFileSync(join(root, REGISTRY), "utf8"));
  } catch {
    return `${REGISTRY} cannot be read as the operation inventory`;
  }
  const listed = (registry as { operations?: unknown } | null)?.operations;
  if (!Array.isArray(listed)) return `${REGISTRY} lists no operations array`;
  const kinds = new Map<string, string>();
  const problems: string[] = [];
  listed.forEach((entry: unknown, at) => {
    const { opId, kind } = (entry ?? {}) as { opId?: unknown; kind?: unknown };
    if (typeof opId !== "string" || typeof kind !== "string")
      problems.push(
        `${REGISTRY} operation entry ${at} has no string opId and kind`,
      );
    else if (kinds.has(opId))
      problems.push(`${REGISTRY} lists ${opId} more than once`);
    else kinds.set(opId, kind);
  });
  return { kinds, problems };
}

/** Where the catalog's headings and the machine-checked registry (the
    operation inventory) disagree: a heading the reader misses, a repeated
    operation, an operation only one of them lists, or a different kind. */
export function inventoryProblems(root: string): string[] {
  const problems = headingProblems(root);
  const registered = registryKinds(root);
  if (typeof registered === "string") return [...problems, registered];
  problems.push(...registered.problems);
  const catalog = new Map(
    readCatalogOperations(root).map((op) => [op.id, op.kind]),
  );
  for (const [id, kind] of catalog) {
    const other = registered.kinds.get(id);
    if (other === undefined)
      problems.push(`${id} is in the catalog but not in ${REGISTRY}`);
    else if (other !== kind)
      problems.push(
        `${id} is "${kind}" in the catalog but "${other}" in ${REGISTRY}`,
      );
  }
  for (const id of registered.kinds.keys())
    if (!catalog.has(id))
      problems.push(`${id} is in ${REGISTRY} but not in the catalog`);
  return problems;
}
