// Scope: what the tests of the dispatcher's loop share beyond the host itself:
// the work their scripted agent does, and what the agents, the Hub and the
// ledger hold of each attempt.
import { Database } from "bun:sqlite";
import {
  eventually,
  type openExecutionHost,
} from "./dispatcher-host-fixture.ts";
import { agentLog, isolatedAgents, USAGE_LINE } from "./harness/session.ts";
import type { Suite } from "./harness/suite.ts";
import { hex } from "./hub-offer-fixture.ts";

export type World = Awaited<ReturnType<typeof openExecutionHost>>;

export const PATCH =
  "diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x\n";

/** An agent that adds one file and proposes it on `proposedBranch`. */
export const pickupPlan = (proposedBranch: string) => ({
  files: {
    "a.patch": PATCH,
    "pr.json": JSON.stringify({ title: "Add it", body: "Why.", draft: true }),
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Added it.",
      artifacts: [
        { artifactId: "patch", kind: "patch", relativePath: "a.patch" },
        { artifactId: "pr", kind: "pr-draft", relativePath: "pr.json" },
      ],
      proposedBranch,
    }),
  },
  stdout: USAGE_LINE,
});

/** Read the Hub's own storage beside it. */
export function query(
  world: World,
  sql: string,
  ...given: (string | number)[]
) {
  using db = new Database(world.hub.config.databasePath, { readonly: true });
  return db.query(sql).values(...given);
}

export const terminalOf = (world: World, attempt = 1) =>
  query(
    world,
    "SELECT terminal FROM attempt WHERE attempt_no=?",
    attempt,
  ).flat();

/** What the Hub holds of each attempt's launch. */
export const launchesOf = (world: World) =>
  query(world, "SELECT attempt_no,status FROM effect ORDER BY attempt_no");

/** Several attempts at once, by the work each is for. */
export function severalAttempts(suiteOf: () => Suite) {
  const logged = (event: string) =>
    agentLog(suiteOf()).filter((entry) => entry.event === event);
  /** How each attempt ended, by its work. */
  const ends = (world: World) =>
    Object.fromEntries(
      query(world, "SELECT work_id,terminal FROM attempt ORDER BY work_id"),
    );
  return {
    offer: async (world: World, items: readonly number[]) => {
      for (const item of items)
        await world.offer({ item, offerId: hex(String(item % 10)) });
    },
    started: () => logged("started"),
    alive: (count: number) =>
      eventually(`${count} agents`, () => {
        const agents = isolatedAgents(suiteOf());
        return agents.length === count && agents;
      }),
    /** That many agents did their work so far and wait for the signal. */
    ready: (count: number) =>
      eventually(`${count} ready`, () => logged("staying").length === count),
    ends,
    ended: (world: World, count: number) =>
      eventually(`${count} ended attempts`, () => {
        const over = Object.values(ends(world)).filter((end) => end !== null);
        return over.length === count;
      }),
    launches: (world: World) =>
      query(world, "SELECT work_id,status FROM effect ORDER BY work_id"),
    called: (world: World, name: string) =>
      world.calls().filter(({ call }) => call === name),
  };
}
