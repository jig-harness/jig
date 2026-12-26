// Scope: what the tests of a Jira issue's offer share: a Hub that has read its
// issues, and time that passes for the Hub, its storage and its host alike.
import { randomBytes } from "node:crypto";
import { issueTarget } from "../../packages/hub/src/intake/index.ts";
import {
  JIRA_PARTITION,
  jiraIssue,
  type openJiraHub,
  PROJECT_ID,
} from "./hub-jira-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";

export type World = Awaited<ReturnType<typeof openJiraHub>>;
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const itemOf = ({ hub }: World, number: number) =>
  hub.hub.sourceItem(
    JIRA_PARTITION,
    issueTarget(PROJECT_ID, String(20_000 + number)),
  );
export const isReadable = ({ intake }: World) =>
  intake.issues?.jira?.isReadable?.() === true;
export const put = (
  { jira, clock }: World,
  number: number,
  fields: Readonly<Record<string, unknown>> = {},
  rest: Parameters<typeof jiraIssue>[3] = {},
) => jira.put(jiraIssue(number, clock.wallMs(), fields, rest));

export function optionsOf({ intake, hub, clock }: World) {
  const { issues: source } = intake;
  if (!source) throw new HubFixtureError("the Hub reads no issues");
  return {
    storage: hub.hub,
    clock: { wallMs: clock.wallMs, sleep: async () => "elapsed" as const },
    random: randomBytes,
    source,
    inTurn: <Result>(run: () => Promise<Result>) => run(),
  };
}

export async function wait({ clock, pass }: World, ms: number) {
  const until = clock.monotonicMs() + ms;
  await pass(() => clock.monotonicMs() >= until, ms + SECOND);
}

/** Start the Hub and wait until it has stored `numbers` and may offer them. */
export async function started(world: World, numbers: readonly number[]) {
  const running = world.intake.start();
  await world.pass(
    () => isReadable(world) && numbers.every((number) => itemOf(world, number)),
    20 * MINUTE,
  );
  return running;
}

export const refused = (code: number) => new Response("{}", { status: code });
/** An answer that breaks off. */
export const lost = () =>
  new Response(
    new ReadableStream({
      start(body) {
        body.enqueue(new TextEncoder().encode('{"id'));
        body.error(new Error("lost"));
      },
    }),
  );

/** Let the storage and the host live at the time of the Hub's other clock. */
export function meetClocks({ clock, scratch }: World) {
  scratch.advance(clock.wallMs() - scratch.clock.now());
}

/** Let `ms` pass for the Hub, its storage and its host alike. */
export async function together(world: World, ms: number) {
  const { clock, pass } = world;
  const until = clock.monotonicMs() + ms;
  await pass(() => {
    meetClocks(world);
    return clock.monotonicMs() >= until;
  }, ms + SECOND);
}
