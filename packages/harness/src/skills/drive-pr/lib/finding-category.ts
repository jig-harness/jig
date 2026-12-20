import {
  headerOf,
  SEVERITY_FIELD,
} from "../../../../../../plugin/shared/drive/severity-formats.ts";

/**
 * Read only the header's first line. Its first `·`-separated field must be a
 * complete severity field, and its immediate successor must be a complete
 * `🏷️ category:` field. This keeps prose and later header fields out of the
 * category channel. Taxonomy validation belongs to the consumer that acts on
 * the value, not this extractor.
 */
const CATEGORY_LEAD_FIELD = new RegExp(
  `${SEVERITY_FIELD.source}$`,
  SEVERITY_FIELD.flags,
);
const CATEGORY_FIELD =
  /^🏷️\s*category:\s*([a-z]+(?:-[a-z]+)*)(?=\s*(?:$|·|\())/u;

/**
 * Return the category token, or `unknown` when the header has no valid field.
 * Freeform category-shaped labels in other reviewer formats remain unknown.
 */
export function categoryOf(text: string): string {
  const line0 = headerOf(text).split("\n", 1)[0] ?? "";
  const fields = line0.split("·");
  if (fields.length < 2 || !CATEGORY_LEAD_FIELD.test(fields[0]?.trim() ?? "")) {
    return "unknown";
  }
  const m = fields[1]?.trim().match(CATEGORY_FIELD);
  return m ? (m[1] ?? "").toLowerCase() : "unknown";
}
