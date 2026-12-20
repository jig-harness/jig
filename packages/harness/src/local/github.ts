// Scope: how a local run reads GitHub: through the repository's governed
// transport (ADR-0021), bundled from its one source in `plugin/shared/`, so
// every read asks the machine's shared budget, is recorded in its cost ledger
// and fails as a closed class. Only the public API is ever asked, because a
// person's public credential may go nowhere else.
import childProcess from "node:child_process";
import type { GitHubApi } from "@jig/hub/source-bindings";
import {
  credentialKey,
  defaultGovernor,
} from "../../../../plugin/shared/outbound/budget.ts";
import { githubFetchTransport } from "../../../../plugin/shared/outbound/github-fetch.ts";
import { recordCall } from "../../../../plugin/shared/outbound/ledger.ts";
import { type Environment, personEnv } from "../agent-env.ts";
import type { InstallationRecord } from "../record.ts";
import { errorName } from "../refusal.ts";
import { parseJson } from "../shape.ts";

/** The one forge a local run is admitted on, and the one address its API has. */
export const GITHUB = "github.com";
export const GITHUB_API = "https://api.github.com";

/** What one read came to: the answer's JSON and headers, or why there is none. */
export type Answer =
  | { readonly ok: true; readonly body: unknown; readonly headers: Headers }
  | {
      readonly ok: false;
      /** GitHub said "not found", which it also says of what the credential may not see. */
      readonly isMissing: boolean;
      readonly reason: string;
    };

/** The governed transport, and the one read the admission makes beside the registry's. */
export interface GitHub {
  readonly api: GitHubApi;
  /** Whether the credential is an App installation's, which answers for itself. */
  readonly isInstallation: boolean;
  get(path: string, deadlineAt: number): Promise<Answer>;
}

/** What the transport reaches outside itself; a test gives its own. */
export type Transport = Pick<
  Parameters<typeof githubFetchTransport>[0],
  "fetch" | "governor" | "record" | "now" | "wait"
>;

/** The machine's own transport: its shared budget, its ledger and its network. */
export const machineTransport = (): Transport => ({
  // A redirect names another repository or another address, and an environment
  // variable can turn certificate checks off; neither holds here.
  fetch: (url, init) =>
    fetch(url, {
      ...init,
      redirect: "manual",
      tls: { rejectUnauthorized: true },
    } as BunFetchRequestInit),
  governor: defaultGovernor(),
  record: recordCall,
});

/** GitHub as the holder of `token` sees it; `signal` ends every read still waiting. */
export function githubAs(
  token: string,
  transport: Transport,
  signal: AbortSignal = new AbortController().signal,
): GitHub {
  const api = githubFetchTransport({
    ...transport,
    baseUrl: GITHUB_API,
    token: () => token,
    credential: credentialKey("github", token),
    caller: "harness/local-run",
  });
  return {
    api,
    isInstallation: token.startsWith("ghs_"),
    get: async (path, deadlineAt) => {
      const called = await api.rest({ path, signal, deadlineAt });
      if (!called.ok)
        return {
          ok: false,
          isMissing: called.failure.code === "not-found",
          reason: `${called.failure.code}: ${called.failure.reason.replace(/\p{Cc}+/gu, " ")}`,
        };
      const read = parseJson(
        called.value.body,
        (value) => ({ ok: true, value }),
        "answer",
      );
      return read.ok
        ? { ok: true, body: read.value, headers: called.value.headers }
        : { ok: false, isMissing: false, reason: "the answer is not JSON" };
    },
  };
}

const TOKEN = /^[\x21-\x7e]{1,1024}$/;
const GH_MS = 5_000;

/** Why gh gave no token; what it printed may hold one, so only how it ended is said. */
function ghFailure(run: childProcess.SpawnSyncReturns<string>): string {
  if (run.error !== undefined) return errorName(run.error);
  if (run.signal !== null) return `ended by ${run.signal}`;
  return run.status === 0 ? "it printed no token" : `exit status ${run.status}`;
}

/** The person's own token for public GitHub, from the variables gh reads it from or from the recorded gh; or why there is none. */
export function githubToken(
  programs: InstallationRecord["programs"],
  cwd: string,
  env: Environment,
): { readonly token: string } | { readonly missing: string } {
  // The same one gh takes, so the proof is made as whoever does the work.
  const name = env.GH_TOKEN ? "GH_TOKEN" : "GITHUB_TOKEN";
  const named = env[name];
  if (named)
    return TOKEN.test(named)
      ? { token: named }
      : { missing: `${name} is set, but to nothing that can be a token` };
  if (programs.gh === undefined)
    return { missing: "GH_TOKEN is not set and no gh is installed" };
  const run = childProcess.spawnSync(
    programs.gh,
    ["auth", "token", "--hostname", GITHUB],
    {
      cwd,
      env: personEnv(env),
      encoding: "utf8",
      timeout: GH_MS,
      maxBuffer: 1 << 16,
      shell: false,
      windowsHide: true,
    },
  );
  const token = run.status === 0 ? run.stdout.trim() : "";
  return TOKEN.test(token)
    ? { token }
    : {
        missing: `gh gave no token (${ghFailure(run)}); \`gh auth status --hostname ${GITHUB}\` may say why`,
      };
}
