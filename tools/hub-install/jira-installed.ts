// Scope: what the installer's Jira commands and its doctor both ask of the
// machine. The doctor starts in a clone in which nothing is generated, so this
// file imports nothing that needs generated files.
import {
  jiraConfig,
  type JiraSignInConfig,
} from "../../packages/hub/src/program/jira-sign-in.ts";
import { readJson } from "./config.ts";
import { HubInstallError } from "./staging.ts";

export const RENEWAL = "jig-renew-jira@read";
export const RENEWAL_TIMER = `${RENEWAL}.timer`;

export const inWords = (error: unknown) =>
  error instanceof Error ? error.message : "not readable";

/** The sign-in that is set up here, or undefined. */
export function signInHere(file: string): JiraSignInConfig | undefined {
  const written = readJson(file);
  if (written === undefined) return undefined;
  try {
    return jiraConfig(Object(written).jira);
  } catch (error) {
    throw new HubInstallError(`${file}: ${inWords(error)}`);
  }
}
