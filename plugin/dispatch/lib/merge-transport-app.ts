/** Resolve the dedicated GitHub App and mint a token restricted to this repository. */
import { createPrivateKey, type KeyObject } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { jigHome } from "../../shared/config-layers.ts";
import { isRecord } from "../../shared/guards.ts";
import { readHostLocalFile } from "../../shared/host-local-file.ts";
import { ok } from "../../shared/outcome.ts";
import {
  credentialKey,
  defaultGovernor,
} from "../../shared/outbound/budget.ts";
import type { BudgetGovernor } from "../../shared/outbound/budget-governor.ts";
import {
  outboundFailure,
  type FailureClass,
  type OutboundFailure,
} from "../../shared/outbound/failure.ts";
import { appJwt } from "../../shared/outbound/github-app-jwt.ts";
import { installationOwner } from "../../shared/outbound/github-credential.ts";
import {
  type Called,
  type GitHubCall,
  githubFetchTransport,
  type RestRequest,
} from "../../shared/outbound/github-fetch.ts";
import { type CallRecord, recordCall } from "../../shared/outbound/ledger.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import type { MergeIdentity } from "./merge-policy.ts";

type AppTransport = ReturnType<typeof githubFetchTransport>;

export interface AppDependencies {
  readKey: (slug: string, appId: number) => Called<KeyObject>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  governor: BudgetGovernor;
  record: (call: CallRecord) => void;
  now: () => number;
}

export const refused = (
  code: FailureClass,
  reason: string,
  sent = false,
): { ok: false; failure: ReturnType<typeof outboundFailure> } => ({
  ok: false,
  failure: outboundFailure(code, reason, { sent }),
});

/**
 * An answer GitHub gave that does not read, as against a refusal: the check
 * could not tell whether the App or the protection would allow the merge.
 * A merge refuses on it all the same (`invalid`).
 */
export const unreadable = (
  reason: string,
  code: FailureClass = "invalid",
): UnreadAnswer => asUnread(outboundFailure(code, reason));

type UnreadAnswer = {
  ok: false;
  failure: OutboundFailure & { unreadable: true };
};

/** A failed read of the check's evidence: its class stands, and it is no refusal. */
export const asUnread = (failure: OutboundFailure): UnreadAnswer => ({
  ok: false,
  failure: { ...failure, unreadable: true },
});

/** Whether a failed App or protection check failed on an answer that did not read (`unreadable`). */
export function answerUnread(failure: OutboundFailure): boolean {
  return "unreadable" in failure && failure.unreadable === true;
}

/** Keep a platform or crypto error code without copying a message that might contain key material. */
function errorCode(error: unknown): string | null {
  const code = isRecord(error) ? error.code : null;
  return typeof code === "string" && /^[A-Z][A-Z_0-9]{1,63}$/.test(code)
    ? code
    : null;
}

function readKey(slug: string, appId: number): Called<KeyObject> {
  const path = join(
    jigHome(),
    "merge-apps",
    slug.toLowerCase(),
    `${appId}.pem`,
  );
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const code = errorCode(error);
    return refused(
      "unauthorized",
      code === "ENOENT"
        ? "the repository's merge App has no key installed on this host"
        : `the repository's merge App key could not be inspected${code === null ? "" : ` (${code})`}`,
    );
  }
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600)
    return refused(
      "unauthorized",
      "the merge App key must be a regular file with mode 0600",
    );
  const file = readHostLocalFile(path);
  if (!file.ok) return refused("unauthorized", file.failure.reason);
  if (file.value === null)
    return refused(
      "unauthorized",
      "the repository's merge App has no key installed on this host",
    );
  try {
    const key = createPrivateKey(file.value.text);
    return key.asymmetricKeyType === "rsa"
      ? ok(key)
      : refused("unauthorized", "the merge App needs an RSA private key");
  } catch (error) {
    const code = errorCode(error);
    return refused(
      "unauthorized",
      `the merge App key is not a readable PEM private key${code === null ? "" : ` (${code})`}`,
    );
  }
}

export function productionAppDependencies(): AppDependencies {
  return {
    readKey,
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
    governor: defaultGovernor(),
    record: recordCall,
    now: currentMs,
  };
}

async function readObject(
  transport: AppTransport,
  request: RestRequest,
): Promise<Called<Record<string, unknown>>> {
  const answer = await transport.rest(request);
  if (!answer.ok) return answer;
  try {
    const body: unknown = JSON.parse(answer.value.body);
    if (isRecord(body)) return ok(body);
  } catch {
    // Invalid credential responses can contain secrets. Report only the error class.
  }
  return unreadable("GitHub returned an unreadable merge App answer");
}

const ORDINARY_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
};
const WORKFLOW_PERMISSIONS = { ...ORDINARY_PERMISSIONS, workflows: "write" };
const METADATA_ONLY = { metadata: "read" };

function limitedPermissions(
  value: unknown,
  required: Readonly<Record<string, string>>,
): boolean {
  const allowed: Readonly<Record<string, string>> = {
    ...required,
    ...METADATA_ONLY,
  };
  return (
    isRecord(value) &&
    Object.entries(required).every(
      ([name, access]) => value[name] === access,
    ) &&
    Object.entries(value).every(
      ([name, access]) =>
        Object.hasOwn(allowed, name) && allowed[name] === access,
    )
  );
}

/** An ordinary merge may use either installation; a workflow merge needs the workflow-capable one. */
function eligibleInstallationPermissions(
  value: unknown,
  workflowChanges: boolean,
): boolean {
  return (
    limitedPermissions(value, WORKFLOW_PERMISSIONS) ||
    (!workflowChanges && limitedPermissions(value, ORDINARY_PERMISSIONS))
  );
}

async function mint(
  app: AppTransport,
  installationId: number,
  call: GitHubCall,
  deps: AppDependencies,
  repositoryId?: number,
  workflowChanges = false,
): Promise<Called<AppTransport>> {
  const required =
    repositoryId === undefined
      ? METADATA_ONLY
      : workflowChanges
        ? WORKFLOW_PERMISSIONS
        : ORDINARY_PERMISSIONS;
  const minted = await readObject(app, {
    ...call,
    path: `app/installations/${installationId}/access_tokens`,
    operation:
      repositoryId === undefined
        ? "dispatch.merge-app.inventory-token"
        : "dispatch.merge-app.token",
    method: "POST",
    body: {
      permissions: required,
      ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }),
    },
  });
  if (!minted.ok) return minted;
  const { token, expires_at, permissions } = minted.value;
  const notIssued =
    "GitHub did not issue an installation token with the requested permissions";
  if (
    typeof token !== "string" ||
    !/^ghs_[A-Za-z0-9_.-]+$/.test(token) ||
    typeof expires_at !== "string" ||
    !Number.isFinite(parseMs(expires_at)) ||
    !isRecord(permissions)
  )
    return unreadable(notIssued, "unauthorized");
  if (
    !(parseMs(expires_at) > deps.now()) ||
    !limitedPermissions(permissions, required)
  )
    return refused("unauthorized", notIssued);
  return ok(
    githubFetchTransport({
      fetch: deps.fetch,
      governor: deps.governor,
      record: deps.record,
      now: deps.now,
      credential: credentialKey("github", token),
      quotaOwner: installationOwner("github.com", installationId),
      token: () => token,
    }),
  );
}

/**
 * A read-only token for this installation proves its repository selection, not
 * whether the App has other installations. The write token is restricted again
 * to the repository ID returned here.
 */
async function repositoryOfInstallation(
  app: AppTransport,
  installationId: number,
  slug: string,
  call: GitHubCall,
  deps: AppDependencies,
): Promise<Called<number>> {
  const readOnly = await mint(app, installationId, call, deps);
  if (!readOnly.ok) return readOnly;
  const inventory = await readObject(readOnly.value, {
    ...call,
    path: "installation/repositories?per_page=2",
    operation: "dispatch.merge-app.repositories",
  });
  if (!inventory.ok) return inventory;
  const { total_count: total, repositories } = inventory.value;
  const notThisOne =
    "the merge App installation must select exactly this repository";
  if (typeof total !== "number" || !Array.isArray(repositories))
    return unreadable(notThisOne, "unauthorized");
  if (total !== 1 || repositories.length !== 1)
    return refused("unauthorized", notThisOne);
  const repository: unknown = repositories[0];
  if (
    !isRecord(repository) ||
    typeof repository.full_name !== "string" ||
    typeof repository.id !== "number" ||
    !Number.isSafeInteger(repository.id) ||
    repository.id <= 0
  )
    return unreadable(notThisOne, "unauthorized");
  return repository.full_name.toLowerCase() === slug.toLowerCase()
    ? ok(repository.id)
    : refused("unauthorized", notThisOne);
}

/** Whether the installation answer carries every field its eligibility is judged on. */
function readsInstallation(
  installation: Record<string, unknown>,
): installation is Record<string, unknown> & { app_slug: string } {
  return (
    typeof installation.id === "number" &&
    typeof installation.app_id === "number" &&
    typeof installation.app_slug === "string" &&
    /^[a-z0-9][a-z0-9-]*$/i.test(installation.app_slug) &&
    typeof installation.repository_selection === "string" &&
    installation.suspended_at !== undefined &&
    isRecord(installation.permissions)
  );
}

export interface AppInstallation {
  login: string;
  transport: AppTransport;
}

/** Find the configured installation using the App's JWT, then obtain a repository-scoped token. */
export async function mergeApp(
  slug: string,
  identity: MergeIdentity,
  call: GitHubCall,
  deps: AppDependencies,
  workflowChanges = false,
): Promise<Called<AppInstallation>> {
  const key = deps.readKey(slug, identity.appId);
  if (!key.ok) return key;
  const shared = {
    fetch: deps.fetch,
    governor: deps.governor,
    record: deps.record,
    now: deps.now,
  };
  const app = githubFetchTransport({
    ...shared,
    credential: credentialKey("github", `merge-app:${identity.appId}`),
    token: () => appJwt(identity.appId, key.value, deps.now()),
  });
  const found = await readObject(app, {
    ...call,
    path: `repos/${slug}/installation`,
    operation: "dispatch.merge-app.installation",
  });
  if (!found.ok) return found;
  const installation = found.value;
  const ineligible =
    "the configured merge App is not an eligible installation of this repository";
  if (!readsInstallation(installation))
    return unreadable(ineligible, "unauthorized");
  const appSlug = installation.app_slug;
  if (
    installation.id !== identity.installationId ||
    installation.app_id !== identity.appId ||
    installation.repository_selection !== "selected" ||
    installation.suspended_at !== null ||
    !eligibleInstallationPermissions(installation.permissions, workflowChanges)
  )
    return refused("unauthorized", ineligible);

  const exact = await repositoryOfInstallation(
    app,
    identity.installationId,
    slug,
    call,
    deps,
  );
  if (!exact.ok) return exact;
  const transport = await mint(
    app,
    identity.installationId,
    call,
    deps,
    exact.value,
    workflowChanges,
  );
  return transport.ok
    ? ok({ login: `${appSlug.toLowerCase()}[bot]`, transport: transport.value })
    : transport;
}
