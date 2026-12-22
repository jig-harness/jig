import type { WorkerGlobalLike } from "../sw.ts";

export const SW_ORIGIN = "https://hub.example.ts.net";

export function fakeCaches(
  initial: Record<string, Map<string, Response>> = {},
) {
  const buckets = new Map<string, Map<string, Response>>(
    Object.entries(initial).map(([name, entries]) => [name, new Map(entries)]),
  );
  return {
    buckets,
    storage: {
      async open(name: string) {
        let map = buckets.get(name);
        if (!map) {
          map = new Map();
          buckets.set(name, map);
        }
        return {
          async match(request: Request | string) {
            const key = typeof request === "string" ? request : request.url;
            return map.get(key) ?? map.get(new URL(key, SW_ORIGIN).pathname);
          },
          async put(request: Request | string, response: Response) {
            const key = typeof request === "string" ? request : request.url;
            map.set(key, response);
          },
        };
      },
      async match(request: Request, { cacheName }: { cacheName: string }) {
        const map = buckets.get(cacheName);
        return map?.get(request.url) ?? map?.get(new URL(request.url).pathname);
      },
      async has(name: string) {
        return buckets.has(name);
      },
      async keys() {
        return [...buckets.keys()];
      },
      async delete(name: string) {
        return buckets.delete(name);
      },
    },
  };
}

export function fakeWorker(
  fetchImpl: (request: Request) => Promise<Response>,
  initialCaches: Record<string, Map<string, Response>> = {},
) {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const caches = fakeCaches(initialCaches);
  let skipCount = 0;
  let claimed = false;
  const worker: WorkerGlobalLike = {
    location: { origin: SW_ORIGIN },
    caches: caches.storage,
    clients: {
      async claim() {
        claimed = true;
      },
    },
    async skipWaiting() {
      skipCount += 1;
    },
    fetch: fetchImpl,
    addEventListener(type: string, listener: (event: never) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener as (event: unknown) => void);
      listeners.set(type, list);
    },
  };
  return {
    worker,
    caches,
    skipped: () => skipCount > 0,
    skipCount: () => skipCount,
    claimed: () => claimed,
    async dispatch(type: string, event: Record<string, unknown>) {
      const pending: Promise<unknown>[] = [];
      let responded: Promise<Response> | undefined;
      const full = {
        ...event,
        waitUntil(promise: Promise<unknown>) {
          pending.push(promise);
        },
        respondWith(response: Response | Promise<Response>) {
          responded = Promise.resolve(response);
        },
      };
      for (const listener of listeners.get(type) ?? []) listener(full);
      await Promise.all(pending);
      return responded !== undefined ? await responded : undefined;
    },
  };
}
