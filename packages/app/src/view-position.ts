export const viewPositionHeader = "X-Jig-View-Position";
export interface ReadPosition {
  readonly serial: number;
  readonly atMs: number;
}

export function readPosition(headers: Headers): ReadPosition | undefined {
  const match = /^(\d+):(\d+)$/.exec(headers.get(viewPositionHeader) ?? "");
  if (!match) return undefined;
  const serial = Number(match[1]);
  const atMs = Number(match[2]);
  return Number.isSafeInteger(serial) && Number.isSafeInteger(atMs) && atMs > 0
    ? { serial, atMs }
    : undefined;
}
