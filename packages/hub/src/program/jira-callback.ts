// Scope: the Hub's part in a consent at Atlassian. A command registers the
// `state` it made, the browser comes back through the front with that `state`
// and a code, and only the command that registered it gets the code. The browser
// has to be that of the person whom the command named. All of it is in memory.
// The Hub has no app's secret, so a code is of no use to it.
import { createHash, randomBytes } from "node:crypto";
import { frontPrincipal } from "../identity/viewer-names.ts";
import { PAGE_HEADERS } from "../identity/refusal-page.ts";
import { RequestRefusal } from "../server/refusal.ts";
import { JIRA_CALLBACK_PATH } from "../server/jira-callback-path.ts";
import { JIRA_CALLBACK_ROUTE } from "../server/routes.ts";
import type { HubHandler, HubReply } from "../server/types.ts";
import {
  type Input,
  InvalidCommand,
  RefusedCommand,
  text,
} from "./administration-input.ts";

/** How long a `state` is good for. */
export const STATE_MS = 10 * 60_000;
const MOST_CONSENTS = 8;
const STATE = /^[\w-]{43}$/;
const CODE = /^[\x21-\x7e]{1,4096}$/;
const ERROR = /^[a-z_]{1,64}$/;
const FIELDS = new Set(["state", "code", "error"]);

type Answer = { readonly code: string } | { readonly error: string };

interface Consent {
  /** What only the command that registered the `state` knows. The `state`
   * itself is in the browser's address. */
  readonly ticketDigest: string;
  /** Whose browser may bring the answer. */
  readonly principalId: string;
  readonly endsAtMs: number;
  answer?: Answer;
}

const digestOf = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function answerIn(query: URLSearchParams): Answer | undefined {
  const code = query.get("code");
  const error = query.get("error");
  if (code !== null && error === null && CODE.test(code)) return { code };
  if (error !== null && code === null && ERROR.test(error)) return { error };
  return undefined;
}

const PAGES = {
  taken: [
    200,
    "Go back to your terminal",
    "The command there goes on by itself. If it asks for the address instead, paste this page's whole address there.",
  ],
  refused: [
    400,
    "Nothing waits for this answer",
    "It was used already, took longer than 10 minutes, the Hub was restarted, or it was started for another person. If the command in your terminal still waits, paste this page's whole address there. Otherwise run it again.",
  ],
} as const;

function page(which: keyof typeof PAGES): HubReply {
  const [status, title, words] = PAGES[which];
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head>
<body>
<h1>${title}</h1>
<p>${words}</p>
</body>
</html>
`;
  return {
    status,
    message: {},
    page: { headers: PAGE_HEADERS, cookies: [], body },
  };
}

/** `now` only goes up: a clock that is set back keeps no `state` longer. */
export function jiraConsents(
  dashboardOrigin: string,
  now = () => performance.now(),
) {
  /** By the digest of the `state`. */
  const waiting = new Map<string, Consent>();

  function dropEnded(): void {
    for (const [state, { endsAtMs }] of waiting)
      if (endsAtMs <= now()) waiting.delete(state);
  }

  /** Whether this was the first answer to a `state` that a command waits for. */
  function arrived(principalId: string, query: URLSearchParams): boolean {
    dropEnded();
    const names = [...query.keys()];
    if (
      new Set(names).size !== names.length ||
      names.some((name) => !FIELDS.has(name))
    )
      return false;
    const consent = waiting.get(digestOf(query.get("state") ?? ""));
    const answer = answerIn(query);
    if (consent?.principalId !== principalId || consent.answer || !answer)
      return false;
    consent.answer = answer;
    return true;
  }

  const callback: HubHandler = ({ principal, query }) => {
    // A bearer of a viewer token did not come through the front.
    if (principal.kind !== "front") throw new RequestRefusal("outside-scope");
    const isTaken = arrived(principal.id, new URLSearchParams(query));
    return page(isTaken ? "taken" : "refused");
  };

  function ownedBy(ticket: string) {
    dropEnded();
    const digest = digestOf(ticket);
    const found = [...waiting].find(
      ([, { ticketDigest }]) => ticketDigest === digest,
    );
    if (!found)
      throw new RefusedCommand("not-found", "no consent waits under this name");
    return found;
  }

  return {
    handlers: { [JIRA_CALLBACK_ROUTE]: callback },
    register(input: Input): { readonly ticket: string } {
      dropEnded();
      const state = text(input, "state");
      if (!STATE.test(state)) throw new InvalidCommand("invalid state");
      const expected = `${dashboardOrigin}${JIRA_CALLBACK_PATH}`;
      if (text(input, "callback") !== expected)
        throw new InvalidCommand(`this Hub's callback is ${expected}`);
      const principalId = frontPrincipal(text(input, "person"));
      if (!principalId) throw new InvalidCommand("invalid person");
      const digest = digestOf(state);
      if (waiting.has(digest)) throw new InvalidCommand("this state is known");
      if (waiting.size >= MOST_CONSENTS)
        throw new RefusedCommand("hub-busy", "too many consents wait already");
      const ticket = randomBytes(32).toString("base64url");
      waiting.set(digest, {
        ticketDigest: digestOf(ticket),
        principalId,
        endsAtMs: now() + STATE_MS,
      });
      return { ticket };
    },
    /** The answer, once, or nothing while the browser is not back. */
    collect(input: Input): Partial<Record<"code" | "error", string>> {
      const [state, { answer }] = ownedBy(text(input, "ticket"));
      if (!answer) return {};
      waiting.delete(state);
      return answer;
    },
    /** The command ended, or got the address another way. */
    end(input: Input): object {
      const [state] = ownedBy(text(input, "ticket"));
      waiting.delete(state);
      return {};
    },
  };
}

export type JiraConsents = ReturnType<typeof jiraConsents>;
