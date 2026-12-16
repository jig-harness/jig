/**
 * Validation for Jig Exchange's optional `discovery` block
 * ([Jig Exchange](../../../design/exchange.md#what-the-pilot-has-to-prove)).
 *
 * Discovery metadata is strictly descriptive, untrusted and excluded from
 * execution and permissions. Validation refuses unsafe text (control or bidi
 * characters, markup/scripts, unsafe URI schemes, credentials/emails), private
 * fields, executable metadata, duplicate topics and paths outside the verified
 * package. Every failure names the exact field and source location.
 */
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { type SanitizePolicy, unsafeString } from "../sanitize.ts";
import type { PackageReader } from "./bundle.ts";
import { validateSafeRelativePath } from "./paths.ts";
import {
  DISCOVERY_VERSION,
  type DiscoveryBlock,
  type ResolveOutcome,
  resolveFailed,
  type ValidatedDiscovery,
} from "./types.ts";

const ALLOWED_DISCOVERY_KEYS = new Set([
  "version",
  "title",
  "summary",
  "topics",
  "docs",
  "example",
]);

const PRIVATE_DISCOVERY_KEYS = new Set([
  "account",
  "accounts",
  "credentials",
  "credential",
  "token",
  "tokens",
  "secret",
  "secrets",
  "host",
  "hosts",
  "local_values",
  "local_paths",
  "local_path",
  "local_overrides",
  "grants",
  "grant",
  "private",
  "internal",
  "organization",
  "org",
  "tenant",
  "email",
  "author_email",
  "owner_email",
  "env",
  "api_key",
]);

const EXECUTABLE_DISCOVERY_KEYS = new Set([
  "check",
  "program",
  "command",
  "commands",
  "cmd",
  "script",
  "scripts",
  "exec",
  "execute",
  "runtime",
  "hook",
  "hooks",
  "instructions",
  "prompt",
  "prompts",
  "agent",
  "access",
  "permissions",
  "permission",
  "outputs",
  "destination",
  "destinations",
  "budget",
  "limits",
  "overrides",
  "overridable",
  "parameters",
  "triggers",
  "selection",
  "context",
  "network",
  "install",
  "postinstall",
  "dependencies",
  "uses",
  "catalogs",
]);

const TOPIC_SLUG = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MAX_TITLE_LEN = 120;
const MAX_SUMMARY_LEN = 500;
const MAX_TOPICS = 16;

/** Unclosed or closed HTML tags (including spaced tags) and comment delimiters. */
const UNSAFE_MARKUP = /<[\s/]*[A-Za-z]|<!--|--!?>/i;
/** Inline or reference-style Markdown links and images. */
const UNSAFE_MARKDOWN_LINK = /!?\[[^\]]*\]\(/;
const UNSAFE_MARKDOWN_REFERENCE = /!?\[[^\]]*\]\[/;
/** Unsafe URI schemes checked after stripping ASCII whitespace so split schemes cannot bypass. */
const UNSAFE_URI_SCHEME = /(?:javascript|vbscript|data|file):/i;
/** Markdown ATX headings, Setext heading underlines, reference link definitions, and fenced code blocks. */
function hasUnsafeMarkdownBlock(raw: string): boolean {
  return raw.split(/\r\n?|\n|\u2028|\u2029/).some((line) => {
    const trimmed = line.trim();
    return (
      /^#{1,6}\s/.test(trimmed) ||
      /^(?:=+|-+)$/.test(trimmed) ||
      /^\[[^\]]+\]:/.test(trimmed) ||
      /^`{3,}/.test(trimmed) ||
      /^~{3,}/.test(trimmed)
    );
  });
}
const SINGLE_LINE_BREAK = /[\n\r\t\u2028\u2029]/;

const DEFAULT_SANITIZE: SanitizePolicy = { version: 1, exact: [] };

/** Return true when untrusted text contains markup, Markdown blocks/links, unsafe URI schemes, control/bidi chars, or secrets. */
export function hasUnsafeTextPattern(
  raw: string,
  options: { singleLine: boolean; policy?: SanitizePolicy },
): boolean {
  if (options.singleLine && SINGLE_LINE_BREAK.test(raw)) return true;
  if (
    UNSAFE_MARKUP.test(raw) ||
    UNSAFE_MARKDOWN_LINK.test(raw) ||
    UNSAFE_MARKDOWN_REFERENCE.test(raw) ||
    hasUnsafeMarkdownBlock(raw)
  ) {
    return true;
  }
  if (UNSAFE_URI_SCHEME.test(raw.replace(/[\t\n\r ]+/g, ""))) return true;
  return unsafeString(raw, options.policy ?? DEFAULT_SANITIZE) !== null;
}

function checkDiscoveryKeys(
  raw: Record<string, unknown>,
  location: string,
): ResolveOutcome<true> {
  for (const key of Object.keys(raw)) {
    if (ALLOWED_DISCOVERY_KEYS.has(key)) continue;
    const field = `discovery.${key}`;
    const lower = key.toLowerCase();
    if (EXECUTABLE_DISCOVERY_KEYS.has(lower)) {
      return resolveFailed(
        "executable-metadata",
        `${field} in ${location} is not allowed in discovery metadata`,
        { field, location },
      );
    }
    if (PRIVATE_DISCOVERY_KEYS.has(lower)) {
      return resolveFailed(
        "private-field",
        `${field} in ${location} is a private field and is not allowed in discovery metadata`,
        { field, location },
      );
    }
    return resolveFailed(
      "unknown-key",
      `${field} in ${location} is not a recognized discovery field`,
      { field, location },
    );
  }
  return ok(true);
}

function validatePlainText(
  raw: unknown,
  field: string,
  location: string,
  options: { maxLength: number; singleLine: boolean; policy: SanitizePolicy },
): ResolveOutcome<string> {
  if (typeof raw !== "string") {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a string`,
      {
        field,
        location,
      },
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || raw.length > options.maxLength) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be 1 to ${options.maxLength} characters`,
      { field, location },
    );
  }
  if (options.singleLine && SINGLE_LINE_BREAK.test(raw)) {
    return resolveFailed(
      "unsafe-text",
      `${field} in ${location} must be single-line plain text`,
      { field, location },
    );
  }
  if (hasUnsafeTextPattern(raw, options)) {
    return resolveFailed(
      "unsafe-text",
      `${field} in ${location} contains unsafe text, markup, headings, links, control characters or private identifiers`,
      { field, location },
    );
  }
  return ok(trimmed);
}

function parseTopics(
  raw: unknown,
  location: string,
): ResolveOutcome<readonly string[]> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOPICS) {
    return resolveFailed(
      "invalid-type",
      `discovery.topics in ${location} must hold 1 to ${MAX_TOPICS} topic names`,
      { field: "discovery.topics", location },
    );
  }
  const topics: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const field = `discovery.topics[${i}]`;
    if (typeof item !== "string") {
      return resolveFailed(
        "invalid-type",
        `${field} in ${location} must be a string`,
        {
          field,
          location,
        },
      );
    }
    if (!TOPIC_SLUG.test(item)) {
      return resolveFailed(
        "unsafe-text",
        `${field} in ${location} must be a lowercase topic slug (${JSON.stringify(item)})`,
        { field, location },
      );
    }
    if (seen.has(item)) {
      return resolveFailed(
        "duplicate-key",
        `${field} in ${location} repeats topic ${JSON.stringify(item)}`,
        { field, location },
      );
    }
    seen.add(item);
    topics.push(item);
  }
  return ok(topics);
}

/** Validate a raw `discovery` YAML block structurally and lexically. */
export function validateDiscoveryBlock(
  raw: unknown,
  location: string,
  sanitizePolicy: SanitizePolicy = DEFAULT_SANITIZE,
): ResolveOutcome<DiscoveryBlock> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `discovery in ${location} must be a mapping`,
      {
        field: "discovery",
        location,
      },
    );
  }
  const keys = checkDiscoveryKeys(raw, location);
  if (!keys.ok) return keys;
  if (raw.version !== DISCOVERY_VERSION) {
    return resolveFailed(
      "invalid-type",
      `discovery.version in ${location} must be ${DISCOVERY_VERSION}`,
      { field: "discovery.version", location },
    );
  }
  const title = validatePlainText(raw.title, "discovery.title", location, {
    maxLength: MAX_TITLE_LEN,
    singleLine: true,
    policy: sanitizePolicy,
  });
  if (!title.ok) return title;
  const summary = validatePlainText(
    raw.summary,
    "discovery.summary",
    location,
    {
      maxLength: MAX_SUMMARY_LEN,
      singleLine: false,
      policy: sanitizePolicy,
    },
  );
  if (!summary.ok) return summary;
  const topics = parseTopics(raw.topics, location);
  if (!topics.ok) return topics;
  const docs = validateSafeRelativePath(raw.docs, "discovery.docs", location);
  if (!docs.ok) return docs;

  if (raw.example === undefined) {
    return ok({
      version: DISCOVERY_VERSION,
      title: title.value,
      summary: summary.value,
      topics: topics.value,
      docs: docs.value,
    });
  }
  const example = validateSafeRelativePath(
    raw.example,
    "discovery.example",
    location,
  );
  if (!example.ok) return example;
  return ok({
    version: DISCOVERY_VERSION,
    title: title.value,
    summary: summary.value,
    topics: topics.value,
    docs: docs.value,
    example: example.value,
  });
}

async function readUtf8Asset(
  reader: PackageReader,
  relPath: string,
  field: string,
  location: string,
): Promise<ResolveOutcome<{ sha256: string; bytes: number }>> {
  const file = await reader.readFile(relPath, field);
  if (!file.ok) {
    return resolveFailed(file.failure.code, file.failure.reason, {
      field,
      location,
      cause: file.failure.cause,
    });
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(file.value.bytes);
  } catch (error) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is not valid UTF-8 text`,
      { field, location, cause: error },
    );
  }
  return ok({ sha256: file.value.sha256, bytes: file.value.bytes.byteLength });
}

/** Verify that `discovery.docs` and optional `discovery.example` exist inside the verified package. */
export async function verifyDiscoveryAssets(
  block: DiscoveryBlock,
  reader: PackageReader,
  location: string,
): Promise<
  ResolveOutcome<{
    discovery: ValidatedDiscovery;
    docsBytes: number;
    exampleBytes: number | null;
  }>
> {
  const docs = await readUtf8Asset(
    reader,
    block.docs,
    "discovery.docs",
    location,
  );
  if (!docs.ok) return docs;
  if (block.example === undefined) {
    return ok({
      discovery: {
        ...block,
        docsDigest: docs.value.sha256,
        exampleDigest: null,
      },
      docsBytes: docs.value.bytes,
      exampleBytes: null,
    });
  }
  const example = await readUtf8Asset(
    reader,
    block.example,
    "discovery.example",
    location,
  );
  if (!example.ok) return example;
  return ok({
    discovery: {
      ...block,
      docsDigest: docs.value.sha256,
      exampleDigest: example.value.sha256,
    },
    docsBytes: docs.value.bytes,
    exampleBytes: example.value.bytes,
  });
}
