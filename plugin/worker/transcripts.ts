/**
 * Best-effort removal of the harness transcript a provider-account worker run
 * leaves in its account directory.
 */
import { providerLaunchOf } from "../dispatch/lib/accounts.ts";
import type { MachineAccount } from "../dispatch/lib/machine-config.ts";
import { removeLaunchTranscripts } from "../dispatch/lib/provider-transcripts.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import { swallow } from "../shared/errors.ts";

export function bestEffortRemoveTranscript(
  account: MachineAccount,
  stdout: string,
  stderr: string,
): void {
  if (account.provider === undefined || account.vendor === claudeCode.name)
    return;
  const harness = harnessNamed(account.vendor);
  if (harness === null) return;
  const session = harness.sessionIdIn(`${stderr}\n${stdout}`);
  if (session === null) return;
  const providerLaunch = providerLaunchOf(account);
  if (providerLaunch === undefined) return;
  try {
    removeLaunchTranscripts(
      {
        vendor: account.vendor,
        configDir: account.configDir,
        provider: {
          ...providerLaunch,
          ...(account.provider.model === undefined
            ? {}
            : { model: account.provider.model }),
        },
      },
      [session],
    );
  } catch (error) {
    swallow(error, "worker provider transcript cleanup failed");
  }
}
