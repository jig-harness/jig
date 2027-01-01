import { ExitError, USAGE_EXIT } from "../../plugin/shared/cli.ts";

function* fieldParts(value: Uint8Array) {
  const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  let offset = 0;
  while (offset < chunk.length) {
    const end = chunk.indexOf(0, offset);
    if (end === -1) {
      yield { data: chunk.subarray(offset), terminator: false };
      return;
    }
    yield { data: chunk.subarray(offset, end), terminator: true };
    offset = end + 1;
  }
}

/**
 * Decode one NUL-framed record at a time, then reduce it to metadata.
 */
export async function readGitRecords<Parsed>(
  stream: ReadableStream<Uint8Array>,
  width: number,
  parse: (fields: readonly string[], index: number) => Parsed,
): Promise<Parsed[]> {
  const records: Parsed[] = [];
  let fields: string[] = [];
  let parts: Buffer[] = [];
  for await (const chunk of stream) {
    for (const { data, terminator } of fieldParts(chunk)) {
      if (data.length > 0) parts.push(data);
      if (!terminator) continue;
      fields.push(Buffer.concat(parts).toString("utf8"));
      parts = [];
      if (fields.length === width) {
        records.push(parse(fields, records.length));
        fields = [];
      }
    }
  }
  if (parts.length !== 0 || fields.length !== 0)
    throw new ExitError(USAGE_EXIT, "malformed git log metadata stream");
  return records;
}
