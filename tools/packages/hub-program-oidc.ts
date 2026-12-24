// Scope: the settings that turn company sign-in on in an installed Hub, with
// their secret files. The provider's name resolves nowhere, so nothing is sent.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { FRONT_SECRET } from "./hub-enrollment-fixture.ts";

export const PROGRAM_CLIENT_SECRET = "the-hub's-own-client-secret";

export function companySignIn(directory: string) {
  const frontSecretFile = join(directory, "front-secret");
  const clientSecretFile = join(directory, "oidc-client-secret");
  writeFileSync(frontSecretFile, FRONT_SECRET, { mode: 0o600 });
  writeFileSync(clientSecretFile, `${PROGRAM_CLIENT_SECRET}\n`, {
    mode: 0o600,
  });
  return {
    authMode: "both",
    dashboardOrigin: "https://viewer.test",
    frontSecretFile,
    oidc: {
      issuer: "https://company.invalid",
      clientId: "hub-client",
      clientSecretFile,
      scopes: ["openid", "profile", "email"],
      endpointHosts: [],
      groupClaim: "groups",
      groupGrants: [],
    },
  };
}
