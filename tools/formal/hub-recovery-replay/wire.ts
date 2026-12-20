// One JSON text a line between the Hub's process and the log's. Bytes travel as
// base64 text under a key no record of the log uses.

const BYTES = "$bytes";

export const encode = (value: unknown) =>
  JSON.stringify({ value }, (_key, entry: unknown) =>
    entry instanceof Uint8Array
      ? { [BYTES]: Buffer.from(entry).toString("base64") }
      : entry,
  );

export const decode = (text: string): unknown =>
  JSON.parse(text, (_key, entry: unknown) =>
    typeof entry === "object" && entry !== null && BYTES in entry
      ? new Uint8Array(Buffer.from(String(entry[BYTES]), "base64"))
      : entry,
  ).value;
