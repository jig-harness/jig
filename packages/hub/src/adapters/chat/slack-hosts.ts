// Scope: shared Slack host policies and safe URL/error helpers used by both
// the OP-EXT-01 webhook transport and the OP-EXT-02 Socket Mode client.
// `URL` lower-cases a hostname and keeps a trailing dot, so an exact match is enough.
const SLACK_HOOK_HOSTS: ReadonlySet<string> = new Set([
  "hooks.slack.com",
  "hooks.slack-gov.com",
]);

/** Accepted only with the explicit opt-in of a local fake-Slack test. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "[::1]",
  "localhost",
]);

export function redactedErrorCode(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) {
      return code;
    }
    if (/^[A-Za-z0-9_.-]{1,64}$/.test(error.name)) {
      return error.name;
    }
  }
  return fallback;
}

export function parseCheckedHookUrl(
  raw: string,
  allowLoopbackHttp: boolean,
  allowLoopbackHttps = false,
): URL | null {
  if (!URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.protocol === "https:" && SLACK_HOOK_HOSTS.has(parsed.hostname)) {
    return parsed;
  }
  if (
    allowLoopbackHttp &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    (parsed.protocol === "http:" ||
      (allowLoopbackHttps && parsed.protocol === "https:"))
  ) {
    return parsed;
  }
  return null;
}
