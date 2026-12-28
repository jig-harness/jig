// Scope: when the Hub counts its Jira site as readable. While it does not, no
// Jira issue is offered.
//
// The rule: a period starts when the token file holds another token, holds
// none, or Jira refuses the token (401 to any read; non-quota 403 or 404 to a
// read of the whole site). The site is readable once each of `JIRA_SITE_READS` was begun
// and answered usably within the current period. An answer to a read from an
// earlier period changes nothing, whatever order the answers come in.
import type { Fetch } from "../adapters/sources/http.ts";
import { JIRA_SITE_READS } from "../intake/jira-reader.ts";

interface Period {
  readonly token: string | undefined;
  /** The site reads without a usable answer in this period. */
  readonly owed: Set<string>;
  /** When the site became readable in this period, if it has. */
  readableAtMs: number | undefined;
}

const startPeriod = (token: string | undefined): Period => ({
  token,
  owed: new Set(JIRA_SITE_READS),
  readableAtMs: undefined,
});

export function followJiraAccess(
  base: string,
  currentToken: () => string | undefined,
  nowMs: () => number = () => Temporal.Now.instant().epochMilliseconds,
) {
  const siteAddresses = new Set(
    [...JIRA_SITE_READS].map((path) => `${base}${path}`),
  );
  let period = startPeriod(undefined);

  /** The period now, after a look at the token file. */
  function current(): Period {
    const token = currentToken();
    if (token !== period.token) period = startPeriod(token);
    return period;
  }

  /** A refusal counts also when its token is no longer in the file, because
   * the file can hold that token again. A 403 rate-limit response is a spent
   * quota rather than a refused credential. */
  function note(url: string, { status, headers }: Response): void {
    const isQuota =
      status === 403 &&
      (headers.has("retry-after") ||
        headers.get("x-ratelimit-remaining") === "0");
    if (isQuota) return;
    // A single issue or project can be gone or hidden while the token is good.
    const isSiteRead = siteAddresses.has(url.split("?", 1)[0] ?? url);
    if (status === 401 || (isSiteRead && (status === 403 || status === 404)))
      period = startPeriod(period.token);
  }

  return {
    isReadable: () => current().owed.size === 0,
    /** When the current token first proved readable, or undefined while not. */
    readableSinceMs: () => {
      const active = current();
      return active.owed.size === 0 ? active.readableAtMs : undefined;
    },
    /** The token to send. */
    token: () => current().token,
    /** Hears each status as it arrives, so a refusal counts also when the rest
     * of its answer is lost. */
    watch:
      (fetch: Fetch): Fetch =>
      async (url, init) => {
        const response = await fetch(url, init);
        note(url, response);
        return response;
      },
    /** Called before a site read begins. The reader calls what it returns once
     * it could use the answer. */
    siteRead(path: string) {
      const begunIn = current();
      return () => {
        if (current() !== begunIn) return;
        begunIn.owed.delete(path);
        if (begunIn.owed.size === 0 && begunIn.readableAtMs === undefined)
          begunIn.readableAtMs = nowMs();
      };
    },
  };
}
