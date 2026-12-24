import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_REMOTE } from "../../../../../plugin/shared/consumer.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { git, gitIdentityEnv } from "../../../../../plugin/shared/proc.ts";

const REMOTE_KEY = "jig.policyRemote";
const NO_REMOTE = { name: DEFAULT_REMOTE, url: null };

/** Git metadata selects the policy remote. A clone with several must name one locally. */
export async function trustedPolicyRemote(
  root: string,
): Promise<Outcome<{ name: string; url: string | null }, "unreadable">> {
  if (!existsSync(join(root, ".git"))) return ok(NO_REMOTE);
  const read = (...args: string[]) =>
    git(["-C", root, ...args], {
      env: gitIdentityEnv(),
      timeoutSec: 10,
      stderr: "pipe",
    });
  const configured = await read(
    "config",
    "--local",
    "--no-includes",
    "--get-all",
    REMOTE_KEY,
  );
  const listed = await read("remote");
  if ((configured.code !== 0 && configured.code !== 1) || listed.code !== 0)
    return failed("unreadable", "the clone's policy remote could not be read");
  const remotes = listed.stdout.trim().split("\n").filter(Boolean);
  if (configured.code === 1 && remotes.length === 0) return ok(NO_REMOTE);
  const name =
    configured.code === 0
      ? configured.stdout.trimEnd()
      : remotes.length === 1
        ? remotes[0]
        : undefined;
  if (name === undefined || name.startsWith("-") || !remotes.includes(name))
    return failed(
      "unreadable",
      `set ${REMOTE_KEY} in the clone's local Git configuration to the trusted remote's name`,
    );
  // The address `git fetch` contacts: `url.*.insteadOf` applied, and the first
  // when the remote lists several.
  const resolved = await read("remote", "get-url", name);
  const url = resolved.stdout.trimEnd();
  return resolved.code === 0 && url
    ? ok({ name, url })
    : failed("unreadable", `the policy remote ${name} has no readable URL`);
}
