// Scope: what stands in for Atlassian in the tests of the Jira sign-in: an
// authorization server that replaces a refresh token at every use as
// Atlassian's 3LO page describes, the few read-only requests of the setup
// check, and the installed commands that ask them.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { installEnv } from "./artifact-check.ts";

export const SITE = "11111111-2222-4333-8444-555555555555";
export const CALLBACK = "https://hub.example.com/sources/jira/callback";
export const HUB_ACCOUNT = "5b10a2844c20165700ede21g";
export const LEEWAY_MS = 10 * 60_000;
export const LIFE_MS = 3_600_000;
const INACTIVE_MS = 90 * 24 * LIFE_MS;
const PRELOAD = join(import.meta.dirname, "jira-sign-in-preload.ts");

export type App = "read" | "write";
const SCOPES = {
  read: ["read:jira-work", "read:jira-user"],
  write: ["read:jira-work", "read:jira-user", "write:jira-work"],
} as const;

/** One consent, and every refresh token that came from it. */
interface Grant {
  readonly app: App;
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

export function atlassian() {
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
    isAdministrator: false as unknown,
    /** The other rights that the account has in some project. */
    permissions: [] as readonly string[],
    /** Answers every read-only request with this. */
    readRefuses: undefined as Response | undefined,
    /** The challenge in the address that was opened last. */
    challenge: null as string | null,
    projects: ["ABC"],
    pageSize: 50,
  };
  const nowMs = () => Temporal.Now.instant().epochMilliseconds + state.offsetMs;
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

  /** The old token is answered again for ten minutes, and its earlier
   * successor is worth nothing then. After that, using it ends the consent. */
  function refresh(token: string, app: App): Response {
    const grant = grants.find(
      (one) =>
        one.app === app && (one.current === token || one.usedAtMs.has(token)),
    );
    if (!grant || grant.isEnded) return invalid();
    const usedAtMs = grant.usedAtMs.get(token);
    if (
      usedAtMs === undefined
        ? nowMs() - grant.currentSinceMs > INACTIVE_MS
        : nowMs() - usedAtMs > LEEWAY_MS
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
    const app = (["read", "write"] as const).find(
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

  function read(url: URL, authorization: string | null): Response {
    const holder = access.get((authorization ?? "").replace("Bearer ", ""));
    if (!holder || holder.endsAtMs <= nowMs())
      return new Response("a-private-detail", { status: 401 });
    if (state.readRefuses) return state.readRefuses.clone();
    const { grant } = holder;
    const asked = (url.searchParams.get("permissions") ?? "").split(",");
    const at = Number(url.searchParams.get("startAt"));
    const values = state.projects.slice(at, at + state.pageSize);
    const answers: Record<string, unknown> = {
      "/oauth/token/accessible-resources": state.resources ?? [
        {
          id: SITE,
          name: "Example",
          url: "https://example.atlassian.net",
          scopes: SCOPES[grant.app],
        },
      ],
      [`/ex/jira/${SITE}/rest/api/3/myself`]: {
        accountId: grant.accountId,
        displayName: "Jig \u001b[31mHub",
      },
      [`/ex/jira/${SITE}/rest/api/3/mypermissions`]: {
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
      [`/ex/jira/${SITE}/rest/api/3/project/search`]: {
        isLast: at + values.length >= state.projects.length,
        values: values.map((key) => ({ key })),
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
      return holder !== undefined && holder.endsAtMs > nowMs();
    },
    /** The account agrees in its browser, which gets the code. */
    agree(
      app: App,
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

/** The commands of the installed Hub in `cwd`, with one app's files. */
export function jiraSignIn(
  cwd: string,
  server: Atlassian,
  url: string,
  app: App = "read",
) {
  const root = join(realpathSync(cwd), crypto.randomUUID());
  const signInDirectory = join(root, "sign-in");
  const reader = join(root, "reader");
  const tokenFile = join(reader, "jira");
  const config = join(root, "jira.json");
  const clock = join(root, "clock");
  mkdirSync(signInDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(reader, { mode: 0o700 });
  writeFileSync(clock, "0");
  writeFileSync(
    join(signInDirectory, "client-secret"),
    `${server.clients[app].secret}\n`,
    { mode: 0o600 },
  );
  const settings = {
    app,
    cloudId: SITE,
    clientId: server.clients[app].id,
    callback: CALLBACK,
    projects: ["ABC"],
    signInDirectory,
    tokenFile,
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
        join(cwd, "hub", "main.js"),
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
    config,
    tokenFile,
    signInDirectory,
    signInFile: join(signInDirectory, "sign-in.json"),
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
      return { ...(await finish(child, said, rest)), asked };
    },
    /** Every secret that lies where it must not: the reader gets access
     * tokens in the token file and nothing else, also after a kill. */
    leaked(printed: string): string[] {
      const files = [
        config,
        ...readdirSync(reader).map((name) => join(reader, name)),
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
      JSON.parse(readFileSync(join(signInDirectory, "sign-in.json"), "utf8")),
    status: () => JSON.parse(readFileSync(`${tokenFile}.status.json`, "utf8")),
    token: () => readFileSync(tokenFile, "utf8").split("\n")[0] ?? "",
    /** Whether the reader has an access token, whole or left behind. */
    hasToken: () => existsSync(tokenFile) || existsSync(`${tokenFile}.next`),
  };
}

export type JiraSignIn = ReturnType<typeof jiraSignIn>;
