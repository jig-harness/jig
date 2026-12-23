/**
 * The forge login the client is signed in as, shared by the drive and the
 * follow-up marker: read once through the governed forge transport.
 */
import { isGithubLogin } from "../../../../../plugin/shared/forge-logins.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  forgeIdentityReused,
  forgeLogin,
} from "../../../../../plugin/shared/outbound/github-budget.ts";
import { forge } from "./forge.ts";

type LoginRead = Outcome<string, "unreadable" | "malformed">;
type DirectLoginRead = LoginRead & { unsent?: true };

let directLogin: Promise<DirectLoginRead> | undefined;

/** Let one collector stop waiting while the identity lookup settles. */
async function whileActive<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  aborted: () => T,
): Promise<T> {
  if (signal === undefined) return pending;
  if (signal.aborted) return aborted();
  let stop: (() => void) | undefined;
  const stopped = new Promise<T>((resolve) => {
    stop = () => resolve(aborted());
    signal.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([pending, stopped]).finally(() => {
    if (stop !== undefined) signal.removeEventListener("abort", stop);
  });
}

/** Resolve the authenticated actor through the forge transport. */
export async function readLogin(
  timeoutSec?: number,
  signal?: AbortSignal,
): Promise<LoginRead> {
  if (signal?.aborted)
    return failed("unreadable", "the collector deadline passed");
  // Other commands use this reader too, including a dispatcher that can
  // visit repositories routed to different accounts in the same process.
  if (!forgeIdentityReused()) return readDirectLogin(timeoutSec, signal);
  const login = await whileActive(
    forgeLogin(
      timeoutSec === undefined ? undefined : timeoutSec * 1000,
      undefined,
      undefined,
      signal,
    ),
    signal,
    () => undefined,
  );
  if (signal?.aborted)
    return failed("unreadable", "the collector deadline passed");
  if (login !== undefined)
    return login.ok
      ? login
      : failed(
          login.failure.code === "invalid" ? "malformed" : "unreadable",
          login.failure.reason,
        );
  directLogin ??= readDirectLogin(timeoutSec, signal);
  const attempt = directLogin;
  const read = await attempt;
  if (!read.ok && directLogin === attempt) directLogin = undefined;
  return read;
}

/** Quota discovery is inactive for some credentials and when the budget is off. */
async function readDirectLogin(
  timeoutSec?: number,
  signal?: AbortSignal,
): Promise<DirectLoginRead> {
  const r = await forge(
    ["api", "user", "--jq", ".login"],
    undefined,
    timeoutSec,
    signal,
  );
  if (!r.ok)
    return {
      ...failed("unreadable", r.why),
      ...(r.unsent ? { unsent: true } : {}),
    };
  const login = r.stdout.trim();
  if (!isGithubLogin(login, { bot: true }))
    return failed("malformed", "the answer names no login");
  return ok(login);
}

/** The login the forge client is signed in as; `null` when it cannot say. */
export async function resolveLogin(
  timeoutSec?: number,
  signal?: AbortSignal,
): Promise<string | null> {
  const read = await readLogin(timeoutSec, signal);
  return read.ok ? read.value : null;
}
