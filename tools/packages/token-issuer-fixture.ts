// Scope: what stands in for a GitHub App in the tests: the one GitHub request
// that trades the App's signature for an installation token, with tokens that
// live as long as a test says, and the installed command that asks for them.
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installEnv } from "./artifact-check.ts";
import { PRELOAD } from "./hub-sources-fixture.ts";

const APP = "Iv23exampleapp";
const INSTALLATION = "4711";
const PATH = /\/app\/installations\/(\d+)\/access_tokens$/;

interface Issued {
  readonly token: string;
  readonly endsAtMs: number;
  readonly asked: unknown;
  readonly installationId: string;
}

function claims(part = ""): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString());
}

/** `nowMs` is the clock that ends a token: the one that the programs of a test
 * read, where the test sets that. */
export function tokenIssuer(
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const issued: Issued[] = [];
  const state = {
    lifeMs: 3_600_000,
    /** Answer with this status in place of a token. */
    refuses: undefined as number | undefined,
    /** Only this installation is refused, when one is named. */
    refusing: undefined as string | undefined,
    /** Leave the token out of the answer. */
    forgets: false,
    /** Leave permissions out of the answer. */
    omitPermissions: false,
    /** Runs when a token is made, before the answer says so. */
    made: (() => undefined) as () => Promise<void> | void,
  };

  function isSigned(authorization: string | null): boolean {
    const [header, payload, signature = ""] = (authorization ?? "")
      .replace("Bearer ", "")
      .split(".");
    const { iss, iat, exp } = claims(payload);
    return (
      claims(header).alg === "RS256" &&
      iss === APP &&
      Number(exp) - Number(iat) <= 600 &&
      Number(exp) * 1_000 > nowMs() &&
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      )
    );
  }

  return Object.assign(state, {
    issued,
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    isLive: (token: string) =>
      issued.some((one) => one.token === token && one.endsAtMs > nowMs()),
    /** Undefined for a request that asks for no token. */
    async answer(request: Request): Promise<Response | undefined> {
      const [, installationId = ""] =
        PATH.exec(new URL(request.url).pathname) ?? [];
      if (!installationId) return undefined;
      const asked: unknown = await request.json();
      if (
        state.refuses &&
        (state.refusing === undefined || state.refusing === installationId)
      )
        return new Response("a-private-detail", { status: state.refuses });
      if (!isSigned(request.headers.get("authorization")))
        return Response.json({}, { status: 401 });
      const endsAtMs = nowMs() + state.lifeMs;
      const token = `ghs_example${issued.length + 1}`;
      issued.push({ token, endsAtMs, asked, installationId });
      await state.made();
      const expires_at =
        Temporal.Instant.fromEpochMilliseconds(endsAtMs).toString();
      const permissions =
        !state.omitPermissions &&
        typeof asked === "object" &&
        asked !== null &&
        "permissions" in asked
          ? (asked as { permissions?: unknown }).permissions
          : undefined;
      return Response.json(
        {
          ...(state.forgets ? {} : { token }),
          expires_at,
          ...(permissions === undefined ? {} : { permissions }),
        },
        { status: 201 },
      );
    },
  });
}

export type TokenIssuer = ReturnType<typeof tokenIssuer>;

interface Asked {
  readonly file: string;
  readonly repositories: readonly string[];
  readonly permissions: object;
}

/** The tokens of each installation, one per owner. */
export type Installations = readonly {
  readonly installationId: string;
  readonly tokens: readonly Asked[];
}[];

/** Runs the installed command as its unit does: the key in a directory that
 * only the unit's variable names. `cwd` holds the Hub's package. */
export function tokenRenewer(
  cwd: string,
  { pem }: Pick<TokenIssuer, "pem">,
  sourcesUrl: string,
  tokens: readonly Asked[] | { readonly installations: Installations },
) {
  const config = join(cwd, "renewal", "github-token.json");
  const key = join(cwd, "renewal", "credentials", "app-key");
  mkdirSync(dirname(key), { recursive: true });
  writeFileSync(key, pem, { mode: 0o600 });
  writeFileSync(
    config,
    JSON.stringify(
      Array.isArray(tokens)
        ? { appId: APP, installationId: INSTALLATION, tokens }
        : { appId: APP, ...tokens },
    ),
  );
  const env = {
    ...installEnv(join(cwd, "renewal"), join(cwd, "renewal", "denied.log")),
    JIG_TEST_SOURCES_URL: sourcesUrl,
    CREDENTIALS_DIRECTORY: dirname(key),
  };
  return {
    key,
    config,
    async renew({
      preloads = [],
      env: added = {},
    }: {
      preloads?: readonly string[];
      env?: Record<string, string>;
    } = {}) {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          ...[PRELOAD, ...preloads].flatMap((file) => ["--preload", file]),
          join(cwd, "hub", "main.js"),
          "renew-tokens",
          config,
        ],
        {
          cwd,
          env: { ...env, ...added },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      );
      const [stdout, stderr] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      return {
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        stdout,
        stderr,
      };
    },
  };
}
