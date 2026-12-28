/**
 * The harness's Jira credential: supplies the process environment and the
 * home-directory token-command runner to the pure credential core.
 */

import { homedir } from "node:os";
import { run } from "../../../../../../plugin/shared/drive/proc.ts";
import { runClient } from "../graphql.ts";
import {
  jiraAuthorization as coreJiraAuthorization,
  resolveJiraCredential as coreResolveJiraCredential,
  type AuthorizationOptions,
  type CredentialCode,
  type JiraAuthorization,
  type JiraCredential,
  type JiraLease,
  SHARED_COMMANDS_MAX,
  type TokenRun,
  type TokenRunner,
} from "./core/credential.ts";

export {
  type AuthorizationOptions,
  type CredentialCode,
  type JiraAuthorization,
  type JiraCredential,
  type JiraLease,
  SHARED_COMMANDS_MAX,
  type TokenRun,
  type TokenRunner,
};

// The command runs from the home directory, never the consumer checkout: on
// Windows a bare program name is looked up in the working directory before
// `PATH`, and a checkout could then supply the "broker" that runs.
const runToken: TokenRunner = (argv, timeoutMs) =>
  runClient((a, o) => run(a, { ...o, cwd: homedir() }), argv, {
    timeoutMs,
    signal: undefined,
  });

/** The credential the process environment holds, the first of the three that is set. */
export function resolveJiraCredential(
  env: Record<string, string | undefined> = process.env,
): ReturnType<typeof coreResolveJiraCredential> {
  return coreResolveJiraCredential(env);
}

/** The header `credential` signs every request with. */
export function jiraAuthorization(
  credential: JiraCredential,
  opts: AuthorizationOptions = {},
): JiraAuthorization {
  if (credential.kind !== "command")
    return coreJiraAuthorization(credential, opts);
  return opts.runner === undefined
    ? coreJiraAuthorization(credential, {
        ...opts,
        runner: runToken,
        share: true,
      })
    : coreJiraAuthorization(credential, opts);
}
