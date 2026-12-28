// Scope: how `consent-jira` waits for the browser at the Hub of its own
// machine, over the administration socket. Whatever goes wrong there leaves the
// other way open: the operator pastes the address.
import { askHub } from "./administration-cli.ts";
import { readAdministration } from "./config.ts";

const LOOK_MS = 1_000;

const NOT_THERE =
  "The Hub does not wait for the browser. Paste the whole address that the browser is sent to.";

const never = new Promise<never>(() => undefined);

/** Register the `state`. Undefined when the Hub does not take it. */
export async function waitAtHub({
  hub: hubConfig,
  person,
  state,
  callback,
}: Readonly<Record<"hub" | "person" | "state" | "callback", string>>) {
  const hub = readAdministration(hubConfig);
  let isEnded = false;

  /** What the Hub answers, or undefined and a line for the operator. Where
   * `isPatient`, a Hub that does not answer just now has nothing yet. */
  async function ask(
    command: string,
    fields: object,
    isPatient = false,
  ): Promise<Record<string, unknown> | undefined> {
    let reason: unknown;
    try {
      const answer = await askHub(hub, { command, ...fields });
      if (answer.ok) return Object(answer.value);
      ({ reason } = answer);
    } catch (error) {
      void error;
      if (isPatient) return {};
      reason = "it does not answer";
    }
    if (!isEnded)
      console.error(
        `${NOT_THERE} (${String(reason).replace(/[^\x20-\x7e]/g, "?")})`,
      );
    return undefined;
  }

  const { ticket } =
    (await ask("jira-consent-register", { state, callback, person })) ?? {};
  if (ticket === undefined) return undefined;
  return {
    /** The address the browser came back to, put together again so that it is
     * checked like a pasted one. Never settles when the Hub stops waiting. */
    async address(): Promise<string> {
      while (!isEnded) {
        const answer = await ask("jira-consent-collect", { ticket }, true);
        if (!answer) break;
        for (const name of ["code", "error"]) {
          const value = answer[name];
          if (typeof value === "string")
            return `${callback}?${new URLSearchParams({ state, [name]: value })}`;
        }
        await Bun.sleep(LOOK_MS);
      }
      return never;
    },
    async [Symbol.asyncDispose]() {
      isEnded = true;
      await ask("jira-consent-end", { ticket });
    },
  };
}
