// Scope: what stands in for Atlassian in the tests of the Jira sign-in: an
// authorization server that replaces a refresh token at every use as
// Atlassian's 3LO page describes, the few read-only requests of the setup
// check, and the installed commands that ask them.
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { installEnv } from "./artifact-check.ts";
import { HubFixtureError } from "./hub-server-data.ts";

export const SITE = "11111111-2222-4333-8444-555555555555";
export const CALLBACK = "https://hub.example.com/sources/jira/callback";
export const HUB_ACCOUNT = "5b10a2844c20165700ede21g";
export const LEEWAY_MS = 10 * 60_000;
export const LIFE_MS = 3_600_000;
const INACTIVE_MS = 90 * 24 * LIFE_MS;
export const PRELOAD = join(import.meta.dirname, "jira-sign-in-preload.ts");

export type App = "read" | "write";
/** The apps that Atlassian knows. `next` reads for another account. */
type Client = App | "next" | "other";
const SCOPES = {
  read: ["read:jira-work", "read:jira-user"],
  next: ["read:jira-work", "read:jira-user"],
  other: ["read:jira-work", "read:jira-user"],
  write: ["read:jira-work", "read:jira-user", "write:jira-work"],
} as const;

/** One consent, and every refresh token that came from it. */
interface Grant {
  readonly app: Client;
  readonly accountId: string;
  /** What the address that the account opened asked the exchange to prove. */
  readonly challenge: string | null;
  current: string;
  currentSinceMs: number;
  readonly usedAtMs: Map<string, number>;
  isEnded: boolean;
}

interface Sent {
  readonly path: string;
  readonly body?: Record<string, unknown>;
}

export function atlassian(
  options: { cloudId?: string; nowMs?: () => number } = {},
) {
  const cloudId = options.cloudId ?? SITE;
  const grants: Grant[] = [];
  const codes = new Map<string, Grant>();
  const access = new Map<string, { grant: Grant; endsAtMs: number }>();
  const sent: Sent[] = [];
  /** Every token, code and secret there ever was. */
  const secrets: string[] = [];
  const planted = (kind: string) => {
    const value = `planted-${kind}-${crypto.randomUUID()}`;
    secrets.push(value);
    return value;
  };
  const clients = {
    read: { id: "read-client", secret: planted("secret") },
    next: { id: "next-client", secret: planted("secret") },
    other: { id: "other-client", secret: planted("secret") },
    write: { id: "write-client", secret: planted("secret") },
  };
  const state = {
    offsetMs: 0,
    /** Answer the token request with this instead of doing it. */
    refuses: undefined as Response | undefined,
    /** Runs when the token request has arrived. */
    arrived: (() => undefined) as () => Promise<unknown> | undefined,
    /** Replaces fields of the token answer. */
    tokenAnswer: {} as Record<string, unknown>,
    resources: undefined as unknown,
    /** The account that the site names instead of the one that consented. */
    accountId: undefined as string | undefined,
    isAdministrator: false as unknown,
    /** The other rights that the account has in some project. */
    permissions: [] as readonly string[],
    /** Answers every read-only request with this. */
    readRefuses: undefined as Response | undefined,
    /** The challenge in the address that was opened last. */
    challenge: null as string | null,
    projects: ["ABC"],
    pageSize: 50,
    /** Replaces fields of each page of projects. */
    page: {} as Record<string, unknown>,
  };
  const nowMs = () =>
    (options.nowMs?.() ?? Temporal.Now.instant().epochMilliseconds) +
    state.offsetMs;
  const invalid = () =>
    Response.json(
      {
        error: "invalid_grant",
        error_description: "Unknown or invalid refresh token.",
      },
      { status: 403 },
    );

  function issue(grant: Grant): Response {
    grant.current = planted("refresh");
    grant.currentSinceMs = nowMs();
    const token = planted("access");
    access.set(token, { grant, endsAtMs: nowMs() + LIFE_MS });
    return Response.json({
      access_token: token,
      refresh_token: grant.current,
      expires_in: LIFE_MS / 1_000,
      token_type: "Bearer",
      scope: [...SCOPES[grant.app], "offline_access"].join(" "),
      ...state.tokenAnswer,
    });
  }

  /** Rotating refresh token: the old token is answered again for ten minutes
   * (reuse leeway), and its earlier successor is worth nothing then. After
   * that, or after 90 days of inactivity, using it ends the consent (403
   * invalid_grant).
   * https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/ */
  function refresh(token: string, app: Client): Response {
    const grant = grants.find(
      (one) =>
        one.app === app && (one.current === token || one.usedAtMs.has(token)),
    );
    if (!grant || grant.isEnded) return invalid();
    const usedAtMs = grant.usedAtMs.get(token);
    if (
      usedAtMs === undefined
        ? nowMs() - grant.currentSinceMs >= INACTIVE_MS
        : nowMs() - usedAtMs >= LEEWAY_MS
    ) {
      grant.isEnded = true;
      return invalid();
    }
    if (usedAtMs === undefined) grant.usedAtMs.set(token, nowMs());
    return issue(grant);
  }

  async function token(body: Record<string, unknown>): Promise<Response> {
    await state.arrived();
    if (state.refuses) return state.refuses.clone();
    const app = (["read", "write", "next", "other"] as const).find(
      (one) =>
        clients[one].id === body.client_id &&
        clients[one].secret === body.client_secret,
    );
    if (!app) return Response.json({ error: "access_denied" }, { status: 401 });
    if (body.grant_type === "refresh_token")
      return refresh(String(body.refresh_token), app);
    const grant = codes.get(String(body.code));
    codes.delete(String(body.code));
    const proof = createHash("sha256")
      .update(String(body.code_verifier))
      .digest("base64url");
    return grant?.app === app &&
      body.redirect_uri === CALLBACK &&
      (grant.challenge === null || grant.challenge === proof)
      ? issue(grant)
      : invalid();
  }

  const liveHolder = (a: string | null) => {
    const h = a?.startsWith("Bearer ") ? access.get(a.slice(7)) : undefined;
    return h && h.endsAtMs > nowMs() && !h.grant.isEnded ? h : undefined;
  };

  function read(url: URL, authorization: string | null): Response {
    const holder = liveHolder(authorization);
    if (!holder) return new Response("a-private-detail", { status: 401 });
    if (state.readRefuses) return state.readRefuses.clone();
    const { grant } = holder;
    const asked = (url.searchParams.get("permissions") ?? "").split(",");
    const at = Number(url.searchParams.get("startAt"));
    const values = state.projects.slice(at, at + state.pageSize);
    const answers: Record<string, unknown> = {
      "/oauth/token/accessible-resources": state.resources ?? [
        {
          id: cloudId,
          name: "Example",
          url: "https://example.atlassian.net",
          scopes: SCOPES[grant.app],
        },
      ],
      [`/ex/jira/${cloudId}/rest/api/3/myself`]: {
        accountId: state.accountId ?? grant.accountId,
        displayName: "Jig \u001b[31mHub",
      },
      [`/ex/jira/${cloudId}/rest/api/3/mypermissions`]: {
        permissions: Object.fromEntries(
          asked.map((key) => [
            key,
            {
              havePermission:
                key === "ADMINISTER"
                  ? state.isAdministrator
                  : state.permissions.includes(key),
            },
          ]),
        ),
      },
      [`/ex/jira/${cloudId}/rest/api/3/project/search`]: {
        startAt: at,
        maxResults: state.pageSize,
        total: state.projects.length,
        isLast: at + values.length >= state.projects.length,
        ...(at + values.length < state.projects.length
          ? { nextPage: `https://api.atlassian.com/${at + values.length}` }
          : {}),
        values: values.map((key) => ({ key })),
        ...state.page,
      },
    };
    const answer = answers[url.pathname.replace("/api.atlassian.com", "")];
    return answer === undefined
      ? new Response("", { status: 404 })
      : Response.json(answer);
  }

  return Object.assign(state, {
    sent,
    secrets,
    clients,
    nowMs,
    tokenRequests: () => sent.filter(({ body }) => body !== undefined),
    isLive: (value: string) => {
      const holder = access.get(value);
      return (
        holder !== undefined &&
        holder.endsAtMs > nowMs() &&
        !holder.grant.isEnded
      );
    },
    /** Resolves a Bearer header to its active grant, or undefined if expired/ended. */
    bearer: (authorization: string | null) => {
      const holder = liveHolder(authorization);
      if (!holder) return undefined;
      return {
        accountId: holder.grant.accountId,
        app: holder.grant.app,
        scopes: SCOPES[holder.grant.app],
      };
    },
    /** The account agrees in its browser, which gets the code. */
    agree(
      app: Client,
      accountId = HUB_ACCOUNT,
      challenge = state.challenge,
    ): string {
      const code = planted("code");
      codes.set(code, {
        app,
        accountId,
        challenge,
        current: "",
        currentSinceMs: 0,
        usedAtMs: new Map(),
        isEnded: false,
      });
      grants.push(codes.get(code) as Grant);
      return code;
    },
    /** Somebody ends the consent at Atlassian. */
    revoke() {
      for (const grant of grants) grant.isEnded = true;
    },
    async answer(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/auth.atlassian.com/oauth/token") {
        const body = (await request.json()) as Record<string, unknown>;
        sent.push({ path: url.pathname, body });
        return token(body);
      }
      sent.push({ path: `${url.pathname}${url.search}` });
      return read(url, request.headers.get("authorization"));
    },
  });
}

export type Atlassian = ReturnType<typeof atlassian>;

const SIGN_INS = '"/var/lib/jig-jira"';
const TEST_SIGN_INS = "process.env.JIG_TEST_SIGN_INS";

/** A copy of the installed Hub for the renewals, as an operator makes one. The
 * program names one folder of the machine, and the copy gets that name from the
 * test. Nothing else in it is changed. */
export function renewerOf(cwd: string): string {
  const copy = join(cwd, "renewer");
  const program = join(copy, "main.js");
  if (existsSync(copy)) return program;
  cpSync(join(cwd, "hub"), copy, { recursive: true });
  writeFileSync(program, withTestFolder(readFileSync(program, "utf8")));
  return program;
}

/** A program that takes the folder of the sign-ins from the test. */
export function withTestFolder(program: string): string {
  if (program.split(SIGN_INS).length !== 2)
    throw new HubFixtureError("the program names its folder otherwise");
  return program.replace(SIGN_INS, TEST_SIGN_INS);
}

/** The configuration of the Hub in `cwd` as if its database were in PostgreSQL,
 * with the connection in a file that only the Hub's own account may read. The
 * sign-in is another account's, so everything else is all it gets. */
export function closedDatabaseConfig(cwd: string): string {
  const { databasePath, ...rest } = JSON.parse(
    readFileSync(join(cwd, "config.json"), "utf8"),
  );
  const databaseUrlFile = join(realpathSync(cwd), "database-url");
  writeFileSync(databaseUrlFile, "postgres://hub@127.0.0.1:1/hub\n");
  chmodSync(databaseUrlFile, 0);
  const file = join(realpathSync(cwd), "closed-database.json");
  writeFileSync(
    file,
    JSON.stringify({ ...rest, databaseUrlFile, statePath: databasePath }),
  );
  return file;
}

type Conversation = Bun.Subprocess<"pipe", "pipe", "pipe">;

/** What the operator does once the command `child` prints Atlassian's address.
 * Without an address to paste, the answer waits until the question is asked. */
export async function answerConsent(
  child: Conversation,
  server: Atlassian,
  {
    paste,
    confirm = "yes",
  }: {
    readonly paste: (
      state: string,
    ) => string | undefined | Promise<string | undefined>;
    readonly confirm?: string;
  },
) {
  const output = child.stdout.getReader();
  const decoder = new TextDecoder();
  let said = "";
  const until = async (words: RegExp) => {
    for (;;) {
      const found = words.exec(said)?.[0];
      if (found !== undefined) return found;
      const { done, value } = await output.read();
      if (done) return undefined;
      said += decoder.decode(value, { stream: true });
    }
  };
  const address = await until(/https:\/\/auth\S+(?=\n)/);
  const rest = async () => {
    let text = "";
    for (;;) {
      const { done, value } = await output.read();
      if (done) return text;
      text += decoder.decode(value, { stream: true });
    }
  };
  const asked = address === undefined ? undefined : new URL(address);
  if (asked) {
    server.challenge = asked.searchParams.get("code_challenge");
    const pasted = await paste(asked.searchParams.get("state") ?? "");
    if (pasted !== undefined) child.stdin.write(`${pasted}\n${confirm}\n`);
    else if (await until(/Type yes/)) child.stdin.write(`${confirm}\n`);
  }
  await child.stdin.end();
  return { said, rest, asked };
}

/** The commands of the installed Hub in `cwd`, with one app's files. A second
 * app of the same machine is given the `root` of the first. */
export function jiraSignIn(
  cwd: string,
  server: Atlassian,
  url: string,
  app: App = "read",
  root = join(realpathSync(cwd), crypto.randomUUID()),
) {
  const program = renewerOf(cwd);
  const signIns = join(root, "sign-ins");
  const folder = join(signIns, `${SITE}-${app}`);
  const tokenFile = join(folder, "token");
  const statusFile = join(folder, "status.json");
  const config = join(root, `jira-${app}.json`);
  const clock = join(root, `clock-${app}`);
  mkdirSync(folder, { recursive: true, mode: 0o711 });
  writeFileSync(clock, String(server.offsetMs));
  writeFileSync(
    join(folder, "client-secret"),
    `${server.clients[app].secret}\n`,
    { mode: 0o600 },
  );
  const settings = {
    app,
    cloudId: SITE,
    clientId: server.clients[app].id,
    callback: CALLBACK,
    projects: ["ABC"],
    reader: process.getuid?.() ?? 0,
  };
  const configure = (changed: Record<string, unknown> = {}) =>
    writeFileSync(
      config,
      JSON.stringify({ jira: { ...settings, ...changed } }),
    );
  configure();
  const env = {
    ...installEnv(root, join(root, "denied.log")),
    JIG_TEST_ATLASSIAN_URL: url,
    JIG_TEST_CLOCK_FILE: clock,
    JIG_TEST_SIGN_INS: signIns,
  };

  function start(
    args: readonly string[],
    added: Record<string, string> = {},
    preloads: readonly string[] = [],
  ) {
    return Bun.spawn(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        ...[PRELOAD, ...preloads].flatMap((file) => ["--preload", file]),
        program,
        ...args,
      ],
      {
        cwd,
        env: { ...env, ...added },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
        killSignal: "SIGKILL",
      },
    );
  }

  async function finish(
    child: ReturnType<typeof start>,
    before = "",
    rest: () => Promise<string> = () => child.stdout.text(),
  ) {
    const [stdout, stderr] = await Promise.all([
      rest(),
      child.stderr.text(),
      child.exited,
    ]);
    return {
      exitCode: child.exitCode,
      signalCode: child.signalCode,
      stdout: before + stdout,
      stderr,
    };
  }

  return {
    root,
    signIns,
    folder,
    config,
    tokenFile,
    statusFile,
    signInFile: join(folder, "sign-in.json"),
    configure,
    /** Moves the program's clock and Atlassian's together. */
    pass(ms: number) {
      server.offsetMs += ms;
      writeFileSync(clock, String(server.offsetMs));
    },
    renew(added?: Record<string, string>) {
      return finish(start(["renew-tokens", config], added));
    },
    /** The operator starts the command, opens the address it prints, pastes
     * what `paste` makes of its `state` and answers the question. Without an
     * address to paste, the answer waits until the question is asked. */
    async consent({
      args = [],
      env: added,
      paste = (state) => `${CALLBACK}?state=${state}&code=${server.agree(app)}`,
      confirm = "yes",
    }: {
      args?: readonly string[];
      env?: Record<string, string>;
      paste?: (
        state: string,
      ) => string | undefined | Promise<string | undefined>;
      confirm?: string;
    } = {}) {
      const child = start(["consent-jira", config, ...args], added);
      const { said, rest, asked } = await answerConsent(child, server, {
        paste,
        confirm,
      });
      return { ...(await finish(child, said, rest)), asked };
    },
    /** Every secret that lies where it must not: the reader gets access
     * tokens in the token file and nothing else, also after a kill. */
    leaked(printed: string): string[] {
      const own = ["client-secret", "sign-in.json", "sign-in.json.next"];
      const files = [
        config,
        ...readdirSync(folder)
          .filter((name) => !own.includes(name))
          .map((name) => join(folder, name)),
      ];
      return server.secrets.filter(
        (secret) =>
          printed.includes(secret) ||
          files.some(
            (file) =>
              readFileSync(file, "utf8").includes(secret) &&
              !(
                secret.startsWith("planted-access-") &&
                [tokenFile, `${tokenFile}.next`].includes(file)
              ),
          ),
      );
    },
    record: () =>
      JSON.parse(readFileSync(join(folder, "sign-in.json"), "utf8")),
    status: () => JSON.parse(readFileSync(statusFile, "utf8")),
    token: () => readFileSync(tokenFile, "utf8").split("\n")[0] ?? "",
    /** Whether the reader has an access token, whole or left behind. */
    hasToken: () => existsSync(tokenFile) || existsSync(`${tokenFile}.next`),
  };
}

export type JiraSignIn = ReturnType<typeof jiraSignIn>;
