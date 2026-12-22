/** The text a Claude transcript record's message carries, read by the wall readers. */
/** The text blocks of a record's message, each on one line. */
export function textOf(record: Record<string, unknown>): string {
  const message = record.message;
  if (typeof message !== "object" || message === null) return "";
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      typeof (block as Record<string, unknown>).text === "string"
        ? ((block as Record<string, unknown>).text as string)
        : "",
    )
    .join("\n");
}
