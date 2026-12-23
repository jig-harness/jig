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

interface SharedDirectLogin {
  promise: Promise<DirectLoginRead>;
  control: AbortController;
  waiters: number;
  done: boolean;
}

let directLogin: SharedDirectLogin | undefined;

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
  // The shared read runs under its own stop controller: each caller bounds its
  // own wait, and the underlying `gh` read stops once no active caller remains.
  if (directLogin?.done) return directLogin.promise;
  if (timeoutSec !== undefined && !(timeoutSec > 0))
    return failed(
      "unreadable",
      "the GitHub login lookup exceeded its deadline",
    );
  directLogin ??= startDirectLogin();
  return waitForDirectLogin(directLogin, timeoutSec, signal);
}

/** Start the shared direct login read under its own stop controller. */
function startDirectLogin(): SharedDirectLogin {
  const control = new AbortController();
  const started: SharedDirectLogin = {
    promise: readDirectLogin(undefined, control.signal),
    control,
    waiters: 0,
    done: false,
  };
  void started.promise.then(
    (result) => {
      started.done = true;
      if (!result.ok && directLogin === started) directLogin = undefined;
    },
    () => {
      started.done = true;
      if (directLogin === started) directLogin = undefined;
    },
  );
  return started;
}

/**
 * Wait on the shared direct login read under one caller's deadline and signal,
 * stopping the underlying `gh` read once no active caller remains.
 */
function waitForDirectLogin(
  attempt: SharedDirectLogin,
  timeoutSec: number | undefined,
  signal: AbortSignal | undefined,
): Promise<DirectLoginRead> {
  attempt.waiters += 1;
  let active = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const leave = (cancelled: boolean) => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    attempt.waiters -= 1;
    if (cancelled && attempt.waiters === 0 && !attempt.done) {
      if (directLogin === attempt) directLogin = undefined;
      attempt.control.abort();
    }
  };

  return new Promise<DirectLoginRead>((resolve, reject) => {
    const giveUp = (reason: string) => {
      leave(true);
      resolve(failed("unreadable", reason));
    };
    if (timeoutSec !== undefined) {
      timer = setTimeout(
        () => giveUp("the GitHub login lookup exceeded its deadline"),
        Math.min(2_147_483_647, timeoutSec * 1000),
      );
    }
    if (signal !== undefined) {
      onAbort = () => giveUp("the collector deadline passed");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    attempt.promise.then(
      (result) => {
        leave(false);
        resolve(result);
      },
      (error) => {
        leave(false);
        reject(error);
      },
    );
    if (signal?.aborted) onAbort?.();
  });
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
