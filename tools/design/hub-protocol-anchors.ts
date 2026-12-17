import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const FENCE_RE = /^(`{3,}|~{3,})/;
const HEADING_RE = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const HTML_ID_RE = /<a\s+(?:id|name)="([^"]+)"/gi;
const LINK_RE = /\[[^\]]+\]\(([^)\s]+)\)/g;

function stripFencedBlocks(markdown: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (fence === undefined) {
      const open = FENCE_RE.exec(trimmed);
      if (open !== null) {
        fence = open[1];
        continue;
      }
      out.push(line);
    } else if (trimmed.startsWith(fence)) {
      fence = undefined;
    }
  }
  return out.join("\n");
}

function githubSlug(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
}

export function collectAnchors(
  filePath: string,
  cache: Map<string, ReadonlySet<string>>,
): ReadonlySet<string> {
  const cached = cache.get(filePath);
  if (cached !== undefined) return cached;
  const text = stripFencedBlocks(readFileSync(filePath, "utf8"));
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const heading = HEADING_RE.exec(line);
    if (heading?.[1] !== undefined) {
      const base = githubSlug(heading[1]);
      const seen = counts.get(base) ?? 0;
      counts.set(base, seen + 1);
      anchors.add(seen === 0 ? base : `${base}-${seen}`);
    }
    for (const htmlId of line.matchAll(HTML_ID_RE)) {
      if (htmlId[1] !== undefined) anchors.add(htmlId[1]);
    }
  }
  cache.set(filePath, anchors);
  return anchors;
}

function checkLinkTarget(
  docPath: string,
  rawHref: string,
  root: string,
  cache: Map<string, ReadonlySet<string>>,
  failures: string[],
): void {
  if (/^[a-z]+:/i.test(rawHref) || !rawHref.includes("#")) return;
  const [relPath, anchor] = rawHref.split("#");
  if (anchor === undefined || anchor.length === 0) return;
  const targetPath =
    relPath === undefined || relPath.length === 0
      ? docPath
      : resolve(dirname(docPath), relPath);
  const docLabel = relative(root, docPath);
  if (!existsSync(targetPath)) {
    failures.push(`${docLabel}: broken link target "${rawHref}"`);
    return;
  }
  const anchors = collectAnchors(targetPath, cache);
  if (!anchors.has(anchor)) {
    failures.push(
      `${docLabel}: broken anchor "${rawHref}" (missing #${anchor} in ${relative(root, targetPath)})`,
    );
  }
}

export function verifyProtocolMarkdownAnchors(
  root: string,
  protocolDir: string,
  failures: string[],
): void {
  const cache = new Map<string, ReadonlySet<string>>();
  const docs = readdirSync(protocolDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
  for (const doc of docs) {
    const docPath = join(protocolDir, doc);
    const body = stripFencedBlocks(readFileSync(docPath, "utf8"));
    for (const match of body.matchAll(LINK_RE)) {
      const href = match[1];
      if (href !== undefined) {
        checkLinkTarget(docPath, href, root, cache, failures);
      }
    }
  }
}

export interface CatalogRow {
  readonly opId: string;
  readonly kind: string;
  readonly scope: string;
  readonly idempotencyClass: string;
}

export interface SubCatalogSection {
  readonly transportLine: string;
  readonly body: string;
}

const SUB_CATALOG_FILES = [
  "catalog-identity-and-sources.md",
  "catalog-host-and-worker.md",
  "catalog-effects-and-extensions.md",
] as const;

const CATALOG_ROW_RE =
  /^\|\s*`(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`\s*\|\s*`([^`]+)`\s*\|\s*`[^`]+`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/gm;

export function parseCatalogRows(catalogText: string): Map<string, CatalogRow> {
  const rows = new Map<string, CatalogRow>();
  for (const match of catalogText.matchAll(CATALOG_ROW_RE)) {
    const [, opId, kind, scope, idempotencyClass] = match;
    if (
      opId !== undefined &&
      kind !== undefined &&
      scope !== undefined &&
      idempotencyClass !== undefined
    ) {
      rows.set(opId, { opId, kind, scope, idempotencyClass });
    }
  }
  return rows;
}

export function parseSubCatalogSections(
  protocolDir: string,
): Map<string, SubCatalogSection> {
  const sections = new Map<string, SubCatalogSection>();
  const headingRe =
    /^### `(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`[^\n]*$/gm;
  for (const file of SUB_CATALOG_FILES) {
    const text = readFileSync(join(protocolDir, file), "utf8");
    const matches = [...text.matchAll(headingRe)];
    matches.forEach((match, idx) => {
      const opId = match[1];
      const start = match.index ?? 0;
      const end = matches[idx + 1]?.index ?? text.length;
      if (opId === undefined) return;
      const body = text.slice(start, end);
      const transportMatch =
        /^- \*\*Transport \/ Route & Proof:\*\* (.+)$/m.exec(body);
      sections.set(opId, {
        transportLine: transportMatch?.[1] ?? "",
        body,
      });
    });
  }
  return sections;
}
