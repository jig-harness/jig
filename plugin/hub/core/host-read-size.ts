/** The transport limit applies to the UTF-8 bytes of the signed body. */
export const MAX_HOST_BODY_BYTES = 1_048_576;
export const READ_DEFERRED = "deferred";
export const READ_OVERSIZED = "oversized";

const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;

/** Keep positional slots while allowing a caller to ask again for deferred copies. */
export function packHostRead(
  copies: readonly unknown[],
  status: Record<string, unknown> = {},
): string {
  const serialized = copies.map((copy) => {
    const json = JSON.stringify(copy);
    return { json, size: bytes(json) };
  });
  const tail = JSON.stringify(status).slice(1);
  const suffix = tail === "}" ? "}" : `,${tail}`;
  const envelope = bytes(`{"targets":[]${suffix}`);
  const soloEnvelope = copies.length === 1 ? envelope : '{"targets":[]}'.length;
  const deferred = JSON.stringify(READ_DEFERRED);
  const oversized = JSON.stringify(READ_OVERSIZED);
  const slots = serialized.map(({ json, size }) => {
    if (json === "null") return json;
    return size + soloEnvelope > MAX_HOST_BODY_BYTES ? oversized : deferred;
  });
  let size = envelope + Math.max(0, slots.length - 1);
  for (const slot of slots) size += slot.length;
  for (const [index, copy] of serialized.entries()) {
    if (slots[index] !== deferred) continue;
    const next = size + copy.size - deferred.length;
    if (next > MAX_HOST_BODY_BYTES) continue;
    size = next;
    slots[index] = copy.json;
  }
  return `{"targets":[${slots.join(",")}]${suffix}`;
}
