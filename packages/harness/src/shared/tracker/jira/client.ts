/**
 * The harness's Jira client: supplies the process-environment credential
 * reader to the pure client core.
 */

import {
  jiraClient as coreJiraClient,
  type Client,
  type ClientOptions,
  type JiraCredentialReader,
} from "./core/client.ts";
import { jiraAuthorization, resolveJiraCredential } from "./credential.ts";

export type { Client } from "./core/client.ts";

const defaultCredentials: JiraCredentialReader = {
  resolve: () => resolveJiraCredential(),
  authorization: (credential) => jiraAuthorization(credential),
};

/** Build the Jira client with the harness credential reader, or the one given. */
export function jiraClient(
  opts: Omit<ClientOptions, "credentials"> & {
    credentials?: JiraCredentialReader;
  },
): Client {
  return coreJiraClient({
    ...opts,
    credentials: opts.credentials ?? defaultCredentials,
  });
}
