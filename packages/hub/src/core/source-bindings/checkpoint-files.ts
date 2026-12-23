// Scope: storing the canonical signed checkpoint in a single file or in
// bounded UTF-8 fragments. The manifest binds each numbered file to its exact
// bytes. The reassembled document still needs normal checkpoint verification.
import { sha256Hex } from "./digest.ts";
import { isDigest, objectFields } from "./mode-record.ts";
import { isTextOrNull, type Pass, read } from "./reader.ts";
import { refuse } from "./refusals.ts";
import { CHECKPOINT_PART_PREFIX, CHECKPOINT_PATH } from "./subjects.ts";

/** GitHub truncates larger blob texts. Keep the writer and adapter limits in step. */
export const CHECKPOINT_FILE_BYTES = 500_000;
const MAX_CHECKPOINT_PARTS = 32;
/** The most text one checkpoint's files hold together: its parts and the manifest that names them. */
export const CHECKPOINT_MOST_TEXT =
  (MAX_CHECKPOINT_PARTS + 1) * CHECKPOINT_FILE_BYTES;
const MANIFEST_PREFIX = '{"parts":';
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const partPath = (index: number) => `${CHECKPOINT_PART_PREFIX}${index + 1}.txt`;
const manifestText = (digests: readonly string[]) =>
  `${JSON.stringify({ parts: digests })}\n`;

/** The files to write together in one checkpoint commit. */
export async function checkpointFiles(
  text: string,
): Promise<{ [CHECKPOINT_PATH]: string } & Record<string, string>> {
  const bytes = encoder.encode(text);
  if (bytes.length <= CHECKPOINT_FILE_BYTES) return { [CHECKPOINT_PATH]: text };

  const files: Record<string, string> = {};
  const digests: string[] = [];
  for (let start = 0; start < bytes.length; ) {
    if (digests.length === MAX_CHECKPOINT_PARTS)
      refuse(
        `checkpoint-too-large: the checkpoint exceeds ${MAX_CHECKPOINT_PARTS} parts of ${CHECKPOINT_FILE_BYTES} bytes`,
      );
    let end = Math.min(start + CHECKPOINT_FILE_BYTES, bytes.length);
    // Keep every file valid UTF-8. A continuation byte belongs to the code
    // point that began before it, so move the boundary back to that start.
    while (((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    const part = decoder.decode(bytes.subarray(start, end));
    files[partPath(digests.length)] = part;
    digests.push(await sha256Hex(part));
    start = end;
  }
  return { ...files, [CHECKPOINT_PATH]: manifestText(digests) };
}

/** Reads the checkpoint's root file or one named part. */
export function readCheckpointFile(
  pass: Pass,
  oid: string,
  path = CHECKPOINT_PATH,
): Promise<string | null> {
  return read(
    pass,
    `reading ${path} at ${oid}`,
    () => pass.store.readFile(oid, path),
    isTextOrNull,
    "history-unreadable",
  );
}

function manifestDigests(text: string, oid: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    refuse(`checkpoint-corrupt: invalid checkpoint manifest at ${oid}`);
  }
  const digests: unknown = objectFields(parsed)?.parts;
  if (
    !Array.isArray(digests) ||
    digests.length < 2 ||
    digests.length > MAX_CHECKPOINT_PARTS ||
    !digests.every(isDigest) ||
    manifestText(digests) !== text
  )
    refuse(`checkpoint-corrupt: invalid checkpoint manifest at ${oid}`);
  return digests;
}

/** Reads all named parts as one operation where the adapter can batch them. */
async function readParts(
  pass: Pass,
  oid: string,
  count: number,
): Promise<(string | null)[]> {
  if (count === 0) return [];
  const paths = Array.from({ length: count }, (_, index) => partPath(index));
  const readTogether = pass.store.readCheckpointParts;
  if (readTogether !== undefined) {
    return read(
      pass,
      `reading checkpoint parts at ${oid}`,
      () => readTogether.call(pass.store, oid, paths),
      (value): value is (string | null)[] =>
        Array.isArray(value) &&
        value.length === count &&
        Array.from(value).every(isTextOrNull),
      "history-unreadable",
    );
  }
  const reads = await Promise.allSettled(
    paths.map((path) => readCheckpointFile(pass, oid, path)),
  );
  return reads.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** Reassembles the signed document and retains the parts for history checks. */
export async function readCheckpointDocument(
  pass: Pass,
  oid: string,
  text: string,
): Promise<{ text: string; parts: string[] }> {
  if (!text.startsWith(MANIFEST_PREFIX)) return { text, parts: [] };
  const digests = manifestDigests(text, oid);
  const parts = await readParts(pass, oid, digests.length);
  const verified = await Promise.all(
    parts.map(async (part, index) => {
      if (
        part === null ||
        part.length === 0 ||
        encoder.encode(part).length > CHECKPOINT_FILE_BYTES ||
        (await sha256Hex(part)) !== digests[index]
      )
        refuse(
          `checkpoint-corrupt: ${partPath(index)} at ${oid} is missing, oversized or differs from its manifest`,
        );
      return part;
    }),
  );
  return { text: verified.join(""), parts: verified };
}

/** Proves the files a checkpoint names stayed identical along its walk. */
export async function verifyCheckpointPartsAt(
  pass: Pass,
  oid: string,
  parts: readonly string[],
): Promise<void> {
  const actual = await readParts(pass, oid, parts.length);
  for (const [index, part] of parts.entries()) {
    if (actual[index] !== part)
      refuse(
        `checkpoint-disputed: ${partPath(index)} at ${oid} differs from its checkpoint`,
      );
  }
}
