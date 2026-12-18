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
