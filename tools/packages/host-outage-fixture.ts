// Scope: what the walkthroughs of an outage share: when they run, and which of
// two hosts took an issue.
import { eventually, hasUserManager } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { type Host, PICKUP_LABEL, type TwoHosts } from "./two-hosts-fixture.ts";

export const SLOW = 240_000;
export const TEN_MINUTES = 600_000;

export const postgres = process.env.JIG_HUB_POSTGRES_TEST_URL ?? "";
export const isSkipped =
  !postgres || !hasUserManager || skipsIsolation("an outage of one host");

/** Mark an issue. Returns the host that took it, and the other one. */
export async function taken(
  two: TwoHosts,
  issue: number,
): Promise<[Host, Host]> {
  const { world, hosts } = two;
  const [first, second] = hosts;
  world.openIssue(issue);
  await world.label(issue, PICKUP_LABEL);
  const claims = (host: Host) =>
    host
      .events()
      .some(
        ({ event, workId }) =>
          event === "claimed" && String(workId).endsWith(`:${issue}`),
      );
  return await eventually<[Host, Host]>(`a claim of ${issue}`, () => {
    if (claims(first)) return [first, second];
    return claims(second) && [second, first];
  });
}
