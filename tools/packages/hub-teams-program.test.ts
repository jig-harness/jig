// Scope: an administrator's agent sets up a team on an installed Hub with the
// installed harness, by the steps of docs/runbooks/teams-with-an-agent.md: the
// right, the token that names it, and each command of the page in its order, with
// the answer that stands below it.
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { buildPackage } from "./build-package.ts";
import { withProgram } from "./hub-program-install.ts";

const root = join(import.meta.dir, "../..");
const ADMINISTRATOR = "front:alice@example.com";
const PAGE = join(root, "docs/runbooks/teams-with-an-agent.md");

test("an agent sets up a team through the installed programs, as the page says", async () => {
  await withProgram(async ({ cwd, clock, run, serve, enrollment }) => {
    await buildPackage(root, "packages/harness", join(cwd, "harness"));
    const page = await Bun.file(PAGE).text();
    const local = {
      recoveryLogPath: join(cwd, "recovery.sqlite"),
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    };
    // A Hub that is seven minutes old is out of its first quarantine.
    clock.set(-7 * 60_000);
    run("provision", local);
    await serve(() => Promise.resolve(), { overrides: local });
    clock.set(0);
    await serve(
      async ({ host, feed }) => {
        const programs = enrollment(host);
        const { hostId } = await programs.join({
          role: "dispatcher",
          label: "Builder",
          scope: { repositories: ["sample/widgets"], queues: ["default"] },
          kind: "shared",
        });
        const scope = {
          capabilities: ["fleet.read", "teams.configure"],
          repositories: ["sample/widgets"],
          fleetScope: "all",
        };
        writeFileSync(join(cwd, "teams.json"), JSON.stringify(scope));
        const allowed = ["allow", ADMINISTRATOR, "--scope", "teams.json"];
        await programs.administer(allowed);
        const issue = [
          "token",
          ADMINISTRATOR,
          "--class",
          "human-cli",
          "--label",
          "set up teams",
          "--capability",
          "fleet.read",
          "--capability",
          "teams.configure",
          "--hours",
          "1",
        ];
        const made = await programs.administer(issue);
        expect(made).toMatchObject({ capabilities: scope.capabilities });

        /** One command of the page, by the installed harness. */
        async function jig(line: string) {
          const [args = "", payload] = line.split(" --payload ");
          const child = Bun.spawn(
            [
              process.execPath,
              "--no-env-file",
              "harness/main.js",
              ...args.split(" ").slice(1),
              ...(payload ? ["--payload", payload.slice(1, -1)] : []),
            ],
            {
              cwd,
              env: { HOME: cwd, JIG_HUB_URL: feed, JIG_HUB_TOKEN: made.token },
              stdout: "pipe",
              stderr: "pipe",
              timeout: 60_000,
            },
          );
          const [stdout, stderr] = await Promise.all([
            child.stdout.text(),
            child.stderr.text(),
            child.exited,
          ]);
          return JSON.parse(stdout || stderr).payload;
        }
        const machine = /"hostIds":\["(\w+)"\]/.exec(page)?.[1];
        const token = /"tokenId": "(\w+)"/.exec(page)?.[1];
        assert(machine && token);
        const here = page
          .replaceAll(machine, hostId)
          .replaceAll(token, made.tokenId);
        const steps = [
          ...here.matchAll(
            /```sh\n(jig hub [^\n]+)\n```\n+```json\n([^`]+)```/g,
          ),
        ];
        expect(steps).toHaveLength(7);
        for (const [, line = "", shown = ""] of steps) {
          const answer = await jig(line);
          const expected = JSON.parse(shown);
          // What no page can know beforehand.
          for (const change of expected.changes ?? [])
            change.atMs = expect.any(Number);
          if (expected.nextCursor) expected.nextCursor = expect.any(String);
          expect({ line, answer }).toEqual({ line, answer: expected });
        }
        const hosts = await jig("jig hub fleet hosts --json");
        expect(JSON.stringify(hosts)).toContain(hostId);
      },
      { overrides: local },
    );
  });
}, 90_000);
