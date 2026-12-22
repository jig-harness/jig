// Scope: install the public files of one dashboard build as a unit.
import type { WorkerGlobalLike } from "./sw.ts";

const ROOT = "/relay-build/";
const PAGE = "/relay.html";
const CORE = ["/relay.js", "/styles.css", "/manrope.ttf"];

export type ShellFiles = Readonly<Record<string, string>>;

class ShellUnavailable extends Error {}

/** The device refused to store a file that the Hub had sent whole. */
export class DeviceStorageRefused extends Error {}

function shellPath(build: string, path: string): string {
  return `${ROOT}${build}${path}`;
}

/** Match only generated, build-qualified subresource URLs. */
export function shellAsset(url: URL): string | undefined {
  if (url.search) return;
  return /^\/relay-build\/(jig-relay-[a-f0-9]{24})\/[\w.-]+$/.exec(
    url.pathname,
  )?.[1];
}

function requestFor(worker: WorkerGlobalLike, path: string): Request {
  return new Request(new URL(path, worker.location.origin));
}

function find(worker: WorkerGlobalLike, build: string, path: string) {
  return worker.caches
    .match(requestFor(worker, shellPath(build, path)), { cacheName: build })
    .catch(() => undefined);
}

export async function savedShell(worker: WorkerGlobalLike, build: string) {
  const [page, ...files] = await Promise.all(
    [PAGE, ...CORE].map((path) => find(worker, build, path)),
  );
  return files.every(Boolean) ? page : undefined;
}

async function publicFile(
  worker: WorkerGlobalLike,
  path: string,
  integrity: string,
) {
  // Integrity covers the decoded bytes, even through a compressing front.
  const response = await worker.fetch(
    new Request(requestFor(worker, path), {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      integrity,
      headers: { "X-Jig-Relay-Shell": "1" },
    }),
  );
  if (
    !integrity ||
    response.status !== 200 ||
    response.headers.get("X-Jig-Cacheable") !== "static" ||
    /(?:^|,)\s*no-store\s*(?:,|$)/i.test(
      response.headers.get("Cache-Control") ?? "",
    )
  )
    throw new ShellUnavailable(`Relay build file unavailable: ${path}`);
  return response;
}

function shellHeaders(response: Response): Headers {
  const headers = new Headers();
  for (const name of [
    "Cache-Control",
    "Content-Security-Policy",
    "Content-Type",
    "Referrer-Policy",
    "X-Content-Type-Options",
  ]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

/** A cache may be evicted between the navigation and a subresource request. */
export async function savedAsset(
  worker: WorkerGlobalLike,
  request: Request,
  build: string,
  current: string,
  files: ShellFiles,
): Promise<Response> {
  const cached = await worker.caches
    .match(request, { cacheName: build })
    .catch(() => undefined);
  if (cached) return cached;
  const path = new URL(request.url).pathname.slice(`${ROOT}${build}`.length);
  if (!Object.hasOwn(files, path)) return Response.error();
  const integrity = build === current ? files[path] : request.integrity;
  if (!integrity) return Response.error();
  try {
    const response = await publicFile(worker, path, integrity);
    return new Response(response.body, { headers: shellHeaders(response) });
  } catch {
    return Response.error();
  }
}

export async function installShell(
  worker: WorkerGlobalLike,
  build: string,
  files: ShellFiles,
) {
  const page = await publicFile(worker, PAGE, files[PAGE] ?? "");
  const html = (await page.text())
    .replace("<html ", `<html data-device-build="${build}" `)
    .replace(
      /\b(href|src)="\.\/([\w.-]+)"/g,
      (match, attr: string, file: string) =>
        files[`/${file}`] ? `${attr}="${shellPath(build, `/${file}`)}"` : match,
    );
  const refused = (cause: unknown) => {
    throw new DeviceStorageRefused(`Relay build not stored: ${build}`, {
      cause,
    });
  };
  const cache = await worker.caches.open(build).catch(refused);
  // Commit the page last. An incomplete install can never start a page.
  await Promise.all(
    Object.entries(files)
      .filter(([path]) => path !== PAGE)
      .map(async ([path, integrity]) => {
        const response = await publicFile(worker, path, integrity);
        await cache
          .put(
            requestFor(worker, shellPath(build, path)),
            new Response(response.body, {
              headers: shellHeaders(response),
            }),
          )
          .catch(refused);
      }),
  );
  await cache
    .put(
      requestFor(worker, shellPath(build, PAGE)),
      new Response(html, {
        headers: shellHeaders(page),
      }),
    )
    .catch(refused);
}
