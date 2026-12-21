// Scope: loaded before the installed Hub by its tests, so the program itself
// needs no setting that names another API address. Requests to the two source
// APIs go to the test's loopback server, and a command still reaches its Hub's
// own socket. Any other address is refused.
import { HubFixtureError } from "./hub-server-data.ts";

const SOURCES = ["api.github.com", "api.linear.app"];
const standIn = process.env.JIG_TEST_SOURCES_URL ?? "";
const send = globalThis.fetch;

/** Where the test's server answers for one of the source APIs. */
function stoodIn(input: string | URL | Request): URL {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== "https:" || !SOURCES.includes(url.host))
    throw new HubFixtureError(`no test stands in for ${url.host}`);
  return new URL(`/${url.host}${url.pathname}${url.search}`, standIn);
}

globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit & { unix?: string }) =>
    send(init?.unix ? input : stoodIn(input), init),
  { preconnect: send.preconnect },
);
