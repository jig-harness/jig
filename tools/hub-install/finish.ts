// Scope: what follows the agents' setup, in order and under the installer's
// lock. Each step asks the Hub what stands, so a run that was stopped goes on
// where it was.
import { basename } from "node:path";
import { checkDashboardLogin, nameProblem } from "./access-answer.ts";
import { settleAccess } from "./access.ts";
import { type Accounts, accountsProblem, readAccounts } from "./accounts.ts";
import { type Runner, runCommand } from "./commands.ts";
import { parseRepositorySlug } from "./credentials.ts";
import { checkJoin } from "./join-answer.ts";
import { settleJoin } from "./join.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import { readTailscale } from "./machine.ts";
import type { HubSourceRunner } from "./source.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

export interface FinishOptions {
  /** `/opt/jig/<commit>`, the installed copy. */
  readonly installed: string;
  /** The repository that this Hub works on, as owner/name. */
  readonly repository: string;
  /** The Tailscale name that the person confirmed as theirs, if they did. */
  readonly dashboardLogin?: string | undefined;
  /** The repository that the person lets this machine join for, if they did. */
  readonly join?: string | undefined;
  readonly layout?: Partial<HubInstallLayout>;
  readonly accounts?: Accounts;
  readonly runner?: Runner;
  readonly bun?: string;
}

function installedAccounts(runner: Runner, layout: HubInstallLayout): Accounts {
  const accounts = readAccounts(runner, layout);
  const problem = accountsProblem(layout, accounts);
  if (problem !== undefined) throw new HubInstallError(problem);
  const { hub, agents } = accounts;
  if (hub === undefined || agents === undefined)
    throw new HubInstallError("This machine has no installed Hub");
  return { hub, agents };
}

export async function finishSetup(options: FinishOptions): Promise<void> {
  const { installed, dashboardLogin } = options;
  const layout = layoutWith(options.layout);
  const runner = options.runner ?? runCommand;
  if (!/^[0-9a-f]{40}$/.test(basename(installed)))
    throw new HubInstallError("Expected an installed copy named by its commit");
  const { owner, name } = parseRepositorySlug(options.repository);
  await lockedFile(layout.lockFile, async () => {
    const tailscale = readTailscale(runner);
    checkDashboardLogin(tailscale, dashboardLogin);
    checkJoin(`${owner}/${name}`, options.join);
    const accounts = options.accounts ?? installedAccounts(runner, layout);
    const hub: HubSourceRunner & { layout: HubInstallLayout } = {
      installed,
      bun: options.bun ?? process.execPath,
      layout,
      paths: pathsOf(layout),
      hub: accounts.hub,
      runner,
    };
    if (nameProblem(tailscale) === undefined)
      await settleAccess({
        ...hub,
        login: tailscale.login,
        confirmed: dashboardLogin !== undefined,
        repository: `${owner}/${name}`,
      });
    await settleJoin({
      ...hub,
      agents: accounts.agents,
      confirmed: options.join !== undefined,
      repository: `${owner}/${name}`,
    });
  });
}
