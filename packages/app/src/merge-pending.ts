import {
  isMergeWishRequest,
  type MergeWishRequest,
} from "@jig/protocol/contract";

type Wish = MergeWishRequest["payload"];

export class MergeStorageError extends Error {
  constructor() {
    super(
      "This browser can’t keep the merge request. Allow site storage and try again.",
    );
  }
}

function stored<T>(operation: () => T): T {
  try {
    return operation();
  } catch {
    throw new MergeStorageError();
  }
}

export function pendingMerge(key: string): Wish | undefined {
  return stored(() => {
    const raw = localStorage.getItem(key);
    if (raw === null) return undefined;
    const value: unknown = JSON.parse(raw);
    if (!isMergeWishRequest(value)) throw new MergeStorageError();
    return value.payload;
  });
}

function alone<T>(key: string, operation: () => T): Promise<T> | T {
  return navigator.locks
    ? navigator.locks.request(key, operation)
    : operation();
}

/** Keep only the already-confirmed request, without credentials or file text. */
export async function keepPendingMerge(
  key: string,
  wish: Wish,
  signal: AbortSignal,
): Promise<Wish> {
  return alone(key, () => {
    signal.throwIfAborted();
    const prior = pendingMerge(key);
    if (prior) return prior;
    return stored(() => {
      const raw = JSON.stringify({
        kind: "merge.wish",
        v: 1,
        id: "saved-merge",
        payload: wish,
      });
      localStorage.setItem(key, raw);
      if (localStorage.getItem(key) !== raw) throw new MergeStorageError();
      return wish;
    });
  });
}

export async function clearPendingMerge(
  key: string,
  wish: Wish,
): Promise<void> {
  await alone(key, () =>
    stored(() => {
      if (pendingMerge(key)?.idempotencyKey === wish.idempotencyKey)
        localStorage.removeItem(key);
    }),
  );
}
