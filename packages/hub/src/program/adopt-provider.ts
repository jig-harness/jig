import type { PushStore } from "../push/store.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { OidcAccess } from "../identity/context.ts";

/** Keep the provider's settings that this Hub starts with, before it serves
 * anything. People whom a changed group mapping narrows get a new revision
 * first. Without a provider, what signing in opened ends for good, and so do
 * the notices to the devices of those people. */
export async function adoptProvider(
  hub: Pick<RecoveredHubStorage, "adoptGroupGrants">,
  oidc: Pick<OidcAccess, "issuer" | "groupClaim" | "groupGrants"> | undefined,
  devices: PushStore | undefined,
) {
  const adopted = await hub.adoptGroupGrants(oidc?.groupGrants ?? [], oidc);
  if (adopted.ok && !oidc) devices?.deleteProviderDevices();
  return adopted;
}
