/** The owner policy shared by GitHub webhook admission and App reads. */
import { isRecord } from "../../shared/guards.ts";
import { ok } from "../../shared/outcome.ts";
import { outboundFailure } from "../../shared/outbound/failure.ts";
import type { OutboundOutcome, OutboundPort } from "./outbound.ts";
import type { UnitContext } from "./unit.ts";

export function installationId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

export function installationOwner(installation: unknown): string | undefined {
  if (!isRecord(installation) || !isRecord(installation.account))
    return undefined;
  const { login } = installation.account;
  return typeof login === "string" && login.length > 0 ? login : undefined;
}

export function servesGithubOwner(
  owners: readonly string[] | undefined,
  owner: string | undefined,
): boolean {
  return (
    owners === undefined ||
    (owner !== undefined && owners.includes(owner.toLowerCase()))
  );
}

export const INSTALLATION_OWNER_OPERATION = "hub.installation.owner";

/** The App's installation metadata lookup, using its own credential. */
export async function readInstallationOwner(
  outbound: OutboundPort,
  context: UnitContext,
  id: number,
): Promise<OutboundOutcome<string>> {
  const installation = await outbound.call(context, {
    system: "github",
    operation: INSTALLATION_OWNER_OPERATION,
    repository: null,
    read: true,
    method: "GET",
    path: `/app/installations/${id}`,
  });
  if (!installation.ok) return installation;
  const owner = installationOwner(installation.value.body);
  return owner === undefined
    ? {
        ok: false,
        failure: outboundFailure(
          "invalid",
          "GitHub's installation answer lacks an owner",
        ),
      }
    : ok(owner);
}
