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

/** Let one collector stop waiting without cancelling the shared identity lookup. */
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
    forgeLogin(timeoutSec === undefined ? undefined : timeoutSec * 1000),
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
  // The shared read keeps no caller's deadline or signal: a later caller
  // bounds its own wait, and a caller that stops waiting does not end it.
  directLogin ??= readDirectLogin();
  const attempt = directLogin;
  void attempt.then(
    (result) => {
      if (!result.ok && directLogin === attempt) directLogin = undefined;
    },
    () => {
      if (directLogin === attempt) directLogin = undefined;
    },
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<DirectLoginRead>((resolve) => {
    if (timeoutSec === undefined) return;
    timer = setTimeout(
      () =>
        resolve(
          failed("unreadable", "the GitHub login lookup exceeded its deadline"),
        ),
      Math.min(2_147_483_647, Math.max(0, timeoutSec * 1000)),
    );
  });
  const read = await whileActive(
    Promise.race([attempt, deadline]),
    signal,
    () => undefined,
  ).finally(() => clearTimeout(timer));
  return read ?? failed("unreadable", "the collector deadline passed");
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
