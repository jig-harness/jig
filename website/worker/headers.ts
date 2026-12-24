// The headers every answer of the site carries. They are set here and not in a
// `_headers` file, because every request passes the Worker first and
// Cloudflare documents that file for answers no Worker made.

/** The scripts written into pages, by their hash. `bun run build` fails, and
 * prints the hash, when a page has one that is not listed
 * (scripts/check-policy.ts). */
export const INLINE_SCRIPTS: readonly string[] = [
  // components/FirstPaint.astro
  "sha256-6PL5pmj5ai7x9IHJITp8L+XoPTCuGUjDopTDXFZW474=",
  // pages/factory/index.astro: anchors that moved
  "sha256-cIe5ig64GeJZV+q8go0aWP52n9uYp4s5WaBg7gYdHwI=",
  // pages/factory/[moved].astro
  "sha256-jGgOgmnr0Jwzbw2c7hlX9j24Yz0ggfwHTd7Xg3K+Vno=",
  // components/factory/StationMap.astro: rows that became stations
  "sha256-2u/hScCNWULqtsvobRISwrNnz86KIPqbZptRPJdnB8c=",
];

/** The dashboard's app, which the demo's pages show in frames. */
const FRAMED = "/dashboard/demo/app/";

/** What a page may load: the site's own files. Its drawings place their parts
 * with style attributes, so styles may stand in the page. */
const SITE = [
  "default-src 'none'",
  `script-src 'self' ${INLINE_SCRIPTS.map((hash) => `'${hash}'`).join(" ")}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** The app asks for nothing but its own files, and only the site frames it. */
const APP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join("; ");

/** The scripts the policy of an address lets a page carry in itself. */
export const inlineScriptsAt = (pathname: string): readonly string[] =>
  pathname.startsWith(FRAMED) ? [] : INLINE_SCRIPTS;

const headersFor = (pathname: string): Record<string, string> => {
  const framed = pathname.startsWith(FRAMED);
  return {
    "Content-Security-Policy": framed ? APP : SITE,
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Content-Type-Options": "nosniff",
    // For browsers that do not know frame-ancestors.
    "X-Frame-Options": framed ? "SAMEORIGIN" : "DENY",
  };
};

/** The same answer, with the site's headers. */
export function secured(response: Response, pathname: string): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(headersFor(pathname)))
    headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
