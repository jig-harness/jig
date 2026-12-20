// Scope: command-line entry point for the host timer that renews the Hub's
// GitHub App installation token outside the Hub service account.
import { checked, diagnostic, Refusal } from "./failure.ts";
import { renewGithubInstallationToken } from "./token-renewal.ts";
import { readTokenRenewalConfig } from "./token-renewal-config.ts";

export function isTokenRenewalCommand(
  name: string | undefined,
): name is "renew-github-token" {
  return name === "renew-github-token";
}

export async function runTokenRenewalCommand(
  args: readonly string[],
): Promise<void> {
  try {
    const [file] = args;
    if (!file || args.length !== 1)
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "expected renew-github-token <configuration>",
      );
    const config = checked("invalid-configuration", () =>
      readTokenRenewalConfig(file),
    );
    const outcome = await renewGithubInstallationToken(config, {
      onEvent: (event) => console.error(JSON.stringify(event)),
    });
    if (outcome.ok) {
      console.log(
        JSON.stringify({
          renewed: {
            expiresAt: outcome.expiresAt,
            files: outcome.files,
            recovered: outcome.recovered,
          },
        }),
      );
      return;
    }
    process.exitCode = 1;
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
