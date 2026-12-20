// Scope: a Codex account for the suites, without Codex: a forged sign-in as
// Codex writes it, and the part of its app server the harness speaks to. As
// the real service does, it renews a sign-in with a token that serves once;
// and as the real Codex does, it takes no turns with another process that
// renews. What the account's service knows is a file beside the sign-in.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The token that renews, which no agent may ever find. */
export const RENEWAL = "renewal-token-of-the-suite";

/** What the account's service answers. */
export interface Account {
  /** The renewal token it takes next; it refuses any other. */
  readonly renewal: string;
  readonly limits: Readonly<Record<string, unknown>>;
}

const encoded = (value: unknown): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

const accessToken = (lastsMs: number): string =>
  [
    encoded({ alg: "none" }),
    encoded({
      exp: Math.floor(
        (Temporal.Now.instant().epochMilliseconds + lastsMs) / 1_000,
      ),
      jti: crypto.randomUUID(),
    }),
    "access-token-of-the-suite",
  ].join(".");

const DAY_MS = 24 * 3_600_000;
const UNUSED = { ordinaryUsageAllowed: true, rateLimits: {} };

const signInText = (lastsMs: number, renewal: string): string =>
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: accessToken(lastsMs),
      refresh_token: renewal,
      account_id: "account-of-the-suite",
    },
  });

/** Signs `dir` in anew, for as long as `lastsMs`, with an account that has answered nothing yet. */
export function writeSignIn(
  dir: string,
  { lastsMs = 10 * DAY_MS, limits = UNUSED as Account["limits"] } = {},
): void {
  writeFileSync(join(dir, "auth.json"), signInText(lastsMs, RENEWAL), {
    mode: 0o600,
  });
  const account: Account = { renewal: RENEWAL, limits };
  writeFileSync(join(dir, "account.json"), JSON.stringify(account));
  writeFileSync(join(dir, "renewals.log"), "");
}

const read = (dir: string, name: string) =>
  JSON.parse(readFileSync(join(dir, name), "utf8"));

/** How the service answered each renewal so far. */
export const renewals = (dir: string): string[] =>
  readFileSync(join(dir, "renewals.log"), "utf8").split("\n").slice(0, -1);

/** Speaks as `codex app-server` does, on standard input and output, until the input ends. */
export async function appServer(dir: string): Promise<void> {
  // Read once at the start: the real one does not notice another's renewal.
  const signIn = read(dir, "auth.json");
  const answer = async (method: string, params: Record<string, unknown>) => {
    if (method === "account/rateLimits/read")
      return (read(dir, "account.json") as Account).limits;
    if (method !== "account/read" || params.refreshToken !== true) return {};
    const { renewal, limits } = read(dir, "account.json") as Account;
    const isTaken = signIn.tokens.refresh_token === renewal;
    // Long enough for others to send the same token meanwhile.
    await Bun.sleep(200);
    appendFileSync(
      join(dir, "renewals.log"),
      isTaken ? "renewed\n" : "refused\n",
    );
    if (!isTaken) return { account: null };
    const next = `${RENEWAL}-${crypto.randomUUID()}`;
    writeFileSync(
      join(dir, "account.json"),
      JSON.stringify({ renewal: next, limits }),
    );
    writeFileSync(join(dir, "auth.json"), signInText(10 * DAY_MS, next));
    return { account: { type: "chatgpt" } };
  };
  for await (const line of console) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    console.log(JSON.stringify({ id, result: await answer(method, params) }));
  }
}
