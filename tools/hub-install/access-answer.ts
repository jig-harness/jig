// Scope: whose access to the dashboard it is. Access goes to the Tailscale
// name of this machine, and only after the person who installs has said that
// the name is theirs: a colleague may have signed the machine in.
import { shellQuote } from "../../plugin/shared/cli.ts";
import type { Prompter } from "./answers.ts";
import { type TailscaleInfo, UNNAMED_LOGIN } from "./machine.ts";
import { HubInstallError } from "./staging.ts";

type MachineName = Pick<TailscaleInfo, "login" | "tagged">;

/** Tailscale's login for every machine with a tag. */
const TAGGED_LOGIN = "tagged-devices";

/** Why the Tailscale name of this machine is no person's, if it is none. */
export function nameProblem({
  login,
  tagged,
}: MachineName): string | undefined {
  if (tagged || login === TAGGED_LOGIN)
    return "This machine has a tag in Tailscale, so it belongs to no person there";
  if (login === UNNAMED_LOGIN)
    return "Tailscale does not say whose machine this is";
  // Serve sends other characters encoded, and the Hub would know nobody by them.
  if (!/^[\x21-\x7e]+$/.test(login))
    return "The Tailscale name of this machine has characters that the dashboard cannot take";
  return undefined;
}

/** Refuse a `--dashboard-login` that is not the name of this machine. */
export function checkDashboardLogin(
  tailscale: MachineName,
  given: string | undefined,
): void {
  if (given === undefined) return;
  const problem = nameProblem(tailscale);
  if (problem !== undefined)
    throw new HubInstallError(
      `${problem}. Nobody can get access with --dashboard-login here`,
    );
  if (given.trim().toLowerCase() !== tailscale.login.toLowerCase())
    throw new HubInstallError(
      `--dashboard-login names ${JSON.stringify(given)}, but the Tailscale name of this machine is ${tailscale.login}`,
    );
}

/** Throw away what was typed before now. A yes counts only for a question that
 * the person has seen, and the build before it takes long enough to type in.
 * Lines already entered wait in the terminal, which hands them over at once. */
async function forgetTypedAhead(stdin = process.stdin): Promise<void> {
  if (!stdin.isTTY) return;
  let isCancelled = false;
  const drop = (typed: Buffer) => {
    // Ctrl-C, which is a character like any other while the terminal is raw.
    isCancelled ||= typed.includes(3);
  };
  stdin.setRawMode(true);
  stdin.on("data", drop);
  stdin.resume();
  try {
    await Bun.sleep(100);
  } finally {
    stdin.off("data", drop);
    stdin.pause();
    stdin.setRawMode(false);
  }
  if (isCancelled) throw new HubInstallError("Cancelled");
}

const giveLater = (installed: string, repository: string) =>
  `To give it later, sign this machine in to Tailscale as yourself. Then run this in the clone, with your name:
  sudo ${shellQuote(process.execPath)} --no-env-file tools/hub-install/finish-privileged.ts --installed ${shellQuote(installed)} --repository ${shellQuote(repository)} --dashboard-login '<your Tailscale name>'`;

/** The login that gets access, or undefined when nobody does. */
export async function confirmDashboardLogin({
  tailscale,
  installed,
  repository,
  given,
  prompter,
}: {
  readonly tailscale: MachineName;
  readonly installed: string;
  readonly repository: string;
  readonly given: string | undefined;
  readonly prompter: Prompter | undefined;
}): Promise<string | undefined> {
  checkDashboardLogin(tailscale, given);
  const { login } = tailscale;
  if (given !== undefined) return login;
  const problem = nameProblem(tailscale);
  if (problem !== undefined) console.log(`${problem}.`);
  else if (prompter === undefined)
    console.log(
      `The Tailscale name of this machine is ${login}. Nobody confirmed that this is them.`,
    );
  else {
    // Only here: a run in the background may not touch the terminal.
    await forgetTypedAhead();
    const answer = await prompter.ask(
      `${login} is the Tailscale name of this machine. Is this you? It may then see all machines of this Hub and start, stop and answer work in ${repository}, from every other device signed in with it. [y/N] `,
    );
    if (/^y(?:es)?$/i.test(answer.trim())) return login;
  }
  console.log("This run gives nobody access to the dashboard.");
  console.log(giveLater(installed, repository));
  return undefined;
}
