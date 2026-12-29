// Scope: a token that was asked for narrow is handed out only as narrow. A Hub
// of an earlier version does not know the question and makes a token with
// everything. So the command reads what the Hub stored, and a token that is not
// shown to be as narrow as asked is ended and its secret is never printed.
import { dropped } from "../../../../plugin/shared/dropped.ts";
import type { Answer } from "./carry-over.ts";

type Ask = (message: object) => Promise<Answer>;

/** What the message for a token names, as far as it narrows it. */
type Asked = Partial<Record<(typeof LISTS)[number], readonly string[]>>;
const LISTS = ["capabilities", "repositories"] as const;

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? Reflect.get(value, name)
    : undefined;
const listIn = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** Whether this says what a token holds, and that is no more than was asked. */
const isWithin = (held: unknown, asked: Asked) =>
  LISTS.every((name) => {
    const most: readonly unknown[] | undefined = asked[name];
    const holds = field(held, name);
    return (
      !most ||
      (Array.isArray(holds) && holds.every((one) => most.includes(one)))
    );
  });

/** The Hub may stop between two questions. No answer shows nothing. */
async function answered(answer: Promise<Answer>): Promise<unknown> {
  try {
    const said = await answer;
    return said.ok ? said.value : undefined;
  } catch (error) {
    dropped(error, "a Hub that stops between two questions shows nothing");
    return undefined;
  }
}

/** The token as the Hub lists it now, from its storage. */
async function listed(ask: Ask, tokenId: string): Promise<unknown> {
  return listIn(await answered(ask({ command: "viewers" })))
    .flatMap((viewer) => listIn(field(viewer, "tokens")))
    .find((token) => field(token, "tokenId") === tokenId);
}

async function isEnded(ask: Ask, target: string): Promise<boolean> {
  const ended = await answered(ask({ command: "revoke-token", target }));
  return (
    field(ended, "tokenId") === target &&
    typeof field(ended, "revokedAtMs") === "number"
  );
}

const refused = (reason: string): Answer => ({
  ok: false,
  code: "token-not-narrow",
  reason,
});

/** Ask for a token. One that was to be narrow comes back only if it is. */
export async function askForToken(
  ask: Ask,
  message: object & Asked,
): Promise<Answer> {
  const answer = await ask(message);
  if (!answer.ok || LISTS.every((name) => !message[name])) return answer;
  const tokenId = field(answer.value, "tokenId");
  if (typeof tokenId !== "string")
    return refused(
      "TOKEN NOT ENDED. The running Hub made a token and did not name it. Nobody was shown its secret. Find it with: main.js viewers <configuration>, and end it with: main.js revoke <configuration> token <token ID>",
    );
  if (
    isWithin(answer.value, message) &&
    isWithin(await listed(ask, tokenId), message)
  )
    return answer;
  const why =
    "The running Hub did not show that the token holds only what you asked for. A Hub of an earlier version makes a token with everything";
  return refused(
    (await isEnded(ask, tokenId))
      ? `${why}. Token ${tokenId} is ended, and nobody was shown its secret. Restart the Hub with this version, then ask again`
      : `TOKEN ${tokenId} IS NOT ENDED. ${why}. Nobody was shown its secret. End it as soon as the Hub answers, with: main.js revoke <configuration> token ${tokenId}`,
  );
}
