import { existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_REMOTE } from "../../../../../plugin/shared/consumer.ts";
import { maskCredentials } from "../../../../../plugin/shared/credentials.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { git, gitIdentityEnv } from "../../../../../plugin/shared/proc.ts";

const REMOTE_KEY = "jig.policyRemote";
const NO_REMOTE = { name: DEFAULT_REMOTE, url: null };

/** A name as a refusal shows it: an address cut after its `//` and before its last `@`, a credential masked. */
const masked = (value: string) =>
  maskCredentials(
    value.replace(/\/\/.*/s, "//…").replace(/^.*@/s, "…@"),
    "[redacted]",
  );

/** A value of the key as a refusal shows it: masked, and quoted on one line. */
const shown = (value: string) => JSON.stringify(masked(value));

/** Why the clone's `values` of the key select none of its `remotes`. */
function refusalCause(values: string[], remotes: string[]): string {
  const [value] = values;
  if (value === undefined)
    return `set ${REMOTE_KEY} in the clone's local Git configuration to the trusted remote's name`;
  if (values.length > 1)
    return `${REMOTE_KEY} is set ${values.length} times in the clone's local Git configuration (${values.map(shown).join(", ")}); keep one`;
  if (value.startsWith("-"))
    return `${REMOTE_KEY} must not start with "-" (it is ${shown(value)})`;
  return `${REMOTE_KEY} names ${shown(value)}, which is not a remote of this clone (remotes: ${remotes.map(masked).join(", ") || "none"})`;
}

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
    "--null",
    "--get-all",
    REMOTE_KEY,
  );
  const listed = await read("remote");
  if ((configured.code !== 0 && configured.code !== 1) || listed.code !== 0)
    return failed(
      "unreadable",
      `the clone's policy remote could not be read (${REMOTE_KEY} and the list of remotes)`,
    );
  const remotes = listed.stdout.trim().split("\n").filter(Boolean);
  if (configured.code === 1 && remotes.length === 0) return ok(NO_REMOTE);
  const values = configured.stdout.split("\0").slice(0, -1);
  const name =
    configured.code === 0
      ? values.join("\n").trimEnd()
      : remotes.length === 1
        ? remotes[0]
        : undefined;
  if (name === undefined || name.startsWith("-") || !remotes.includes(name))
    return failed("unreadable", refusalCause(values, remotes));
  // The address `git fetch` contacts: `url.*.insteadOf` applied, and the first
  // when the remote lists several.
  const resolved = await read("remote", "get-url", name);
  const url = resolved.stdout.trimEnd();
  return resolved.code === 0 && url
    ? ok({ name, url })
    : failed(
        "unreadable",
        `the policy remote ${masked(name)} has no readable URL; repair it, or set ${REMOTE_KEY} to another remote's name`,
      );
}
