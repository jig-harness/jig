// What the check inside an isolation asks of the one way out: each forge, and
// one address that is neither a forge nor a model, are refused, or no agent
// starts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { lookup } from "node:dns/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Expected,
  GATEWAY,
  identityAt,
  UNRELATED,
} from "../../../packages/harness/src/isolation-check.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { builtIn, repositoryIn, run } from "./isolation-fixture.ts";
import { type Home, installInto, startSuite, type Suite } from "./suite.ts";

test("asks for a name that no resolver can send a question about", async () => {
  const [host = "", port] = UNRELATED.split(":");
  expect(port).toBe("443");
  expect(host).toEndWith(".invalid");
  // RFC 1035 allows 63 octets, so no DNS message can hold the name.
  expect(host.split(".")[0]?.length).toBeGreaterThan(63);
  await expect(lookup(host)).rejects.toThrow();
});

describe.skipIf(skipsIsolation("isolation-way-out"))(
  "a way out that refuses every forge",
  () => {
    let suite: Suite;
    let installed: Home;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
      const made = await installInto(suite, "way-out", suite.release);
      expectSpawnExit(made.ran, 0, "jig install");
      installed = made;
    }, 60_000);
    afterAll(() => suite?.stop());

    /** Starts the check with a way out that answers `target` with what `says` gives, or not at all. */
    async function askedOf(
      says: (target: string, forges: readonly string[]) => string | undefined,
    ) {
      const { linked } = repositoryIn(suite, `way-out-${crypto.randomUUID()}`);
      const { isolation, env } = await builtIn({ suite, installed }, linked);
      const socket = join(suite.scratch, `${crypto.randomUUID()}.sock`);
      const { program, args } = isolation.enter("/bin/echo", ["started"]);
      const launch = JSON.parse(args.at(-1) ?? "") as { expected: Expected };
      const { expected } = launch;
      const asked: string[] = [];
      const server = createServer((client) => {
        client.on("error", () => client.destroy());
        client.once("data", (head: Buffer) => {
          const target = head.toString("latin1").split(" ")[1] ?? "";
          asked.push(target);
          const status = says(target, expected.forges);
          if (status === undefined) client.destroy();
          else client.end(`HTTP/1.1 ${status}\r\n\r\n`);
        });
      });
      await new Promise<void>((done) => server.listen(socket, done));
      try {
        const places = expected.places.map((place) =>
          place.at === GATEWAY
            ? { ...place, shows: identityAt(socket) }
            : place,
        );
        const command = {
          program,
          args: args
            .with(args.indexOf(GATEWAY) - 1, socket)
            .with(
              -1,
              JSON.stringify({ ...launch, expected: { ...expected, places } }),
            ),
        };
        const ran = await run(command, env);
        return { ran, asked, forges: expected.forges };
      } finally {
        server.close();
        isolation.end();
      }
    }
    const FORBIDDEN = "403 Forbidden";

    test("starts the agent when an unrelated address is refused, too", async () => {
      const { ran, asked, forges } = await askedOf(() => FORBIDDEN);
      expectSpawnExit(ran, 0, "a way out that refuses everything");
      expect(ran.stdout).toBe("started\n");
      expect(asked).toEqual([...forges, UNRELATED]);
    });

    test.each([
      ["admits any other address", "200 Connection Established"],
      ["cannot reach any other address", "502 Bad Gateway"],
      ["does not answer for any other address", undefined],
    ])("is refused when it %s", async (name, status) => {
      const { ran } = await askedOf((target, forges) =>
        forges.includes(target) ? FORBIDDEN : status,
      );
      expectSpawnExit(ran, 1, name);
      expect(ran.stderr).toContain(
        "jig: isolation refused: network: the way out does not refuse an address that is no forge",
      );
      expect(ran.stdout).toBe("");
    });
  },
);
