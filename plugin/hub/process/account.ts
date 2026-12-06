import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { HubSettings, StatReader } from "./settings.ts";

/** The current UID used for file access, even if the image lacks a passwd entry. */
export function runningUid(): number {
  return process.geteuid?.() ?? -1;
}

/** Look up a name in the OS account database, when its standard utility is available. */
function accountUid(user: string): Outcome<number | null, "unreadable"> {
  const reason = `cannot look up the hub's user ${user}`;
  if (/[:\0\r\n]/.test(user)) return failed("unreadable", reason);
  const darwin = process.platform === "darwin";
  const command = darwin ? "dscacheutil" : "getent";
  const args = darwin
    ? ["-q", "user", "-a", "name", user]
    : ["--", "passwd", user];
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 5000 });
  // `getent` exit 2 establishes that its lookup found no matching account.
  // An ENOENT error only establishes that the utility could not be started.
  if (!darwin && result.status === 2) return ok(null);
  if (result.status !== 0 || result.error !== undefined) {
    const detail = [
      result.error?.message,
      result.status === null ? result.signal : `exit ${result.status}`,
      result.stderr?.trim(),
    ]
      .filter(
        (value): value is string => typeof value === "string" && value !== "",
      )
      .join("; ")
      .slice(0, 500);
    return failed(
      "unreadable",
      detail === "" ? reason : `${reason}: ${detail}`,
      result.error,
    );
  }
  const text = result.stdout.trim();
  return darwin
    ? directoryUid(text, user, reason)
    : passwdUid(text, user, reason);
}

function directoryUid(
  text: string,
  user: string,
  reason: string,
): Outcome<number | null, "unreadable"> {
  if (text === "") return ok(null);
  const name = text.match(/^name: (.+)$/m)?.[1];
  const uid = text.match(/^uid: (\d+)$/m)?.[1];
  return name === user && uid !== undefined
    ? ok(Number(uid))
    : failed("unreadable", reason);
}

function passwdUid(
  text: string,
  user: string,
  reason: string,
): Outcome<number | null, "unreadable"> {
  const entry = text.match(/^([^:]+):[^:]*:(\d+):/);
  // getent also accepts a numeric key as a UID. Use only a matching name.
  if (entry?.[1] !== user)
    return /^\d+$/.test(user) ? ok(null) : failed("unreadable", reason);
  return ok(Number(entry[2]));
}

/** An image may lack the named user. In that case the settings owner identifies it. */
export function configuredHubUid(
  settings: Pick<HubSettings, "user" | "path">,
  stat: StatReader = lstatSync,
): Outcome<number, "unreadable"> {
  const account = accountUid(settings.user);
  if (!account.ok) return account;
  if (account.value !== null) return ok(account.value);
  return attempt(
    "unreadable",
    `cannot read ${settings.path}`,
    () => stat(settings.path).uid,
  );
}
