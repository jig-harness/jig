// Who learns which version a Hub is: everybody signed in, and nobody else.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { isRecord } from "../../lib/record.ts";
import { parseHubArgs } from "../../packages/harness/src/hub/arguments.ts";
import type { Build } from "../../packages/protocol/src/build-identity.ts";

const COMMIT = "89abcdef0123456789abcdef0123456789abcdef";
type Told = Readonly<Record<string, { status: number; told: string }>>;

/** The Hub's answers when its build wrote `build` into it. */
async function answers(build?: Build) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      ...(build === undefined
        ? []
        : ["--define", `__JIG_BUILD__=${JSON.stringify(build)}`]),
      join(import.meta.dir, "hub-version-case.ts"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, "the Hub's answers");
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as {
    readonly signedIn: Told;
    readonly others: Told;
  };
}

/** The payload of a reply that was printed with its headers. */
function payload(told: string): unknown {
  const reply: unknown = JSON.parse(told.slice(told.indexOf("\n{")));
  return isRecord(reply) ? reply.payload : undefined;
}

test.each<[string, Build | undefined, object]>([
  [
    "a release",
    { version: "0.512.3", commit: COMMIT, changed: false },
    { version: "0.512.3", commit: COMMIT, uncommittedChanges: false },
  ],
  [
    "a build from a changed checkout",
    { version: null, commit: COMMIT, changed: true },
    { version: null, commit: COMMIT, uncommittedChanges: true },
  ],
  [
    "a Hub run from its source",
    undefined,
    { version: null, commit: null, uncommittedChanges: false },
  ],
])(
  "%s tells its version to a page and a token, and to nobody who is not signed in",
  async (_name, build, expected) => {
    const { signedIn, others } = await answers(build);
    for (const [who, { status, told }] of Object.entries(signedIn))
      expect({ who, status, payload: payload(told) }).toEqual({
        who,
        status: 200,
        payload: expected,
      });
    expect(Object.keys(signedIn)).toEqual(["page", "token"]);
    for (const who of [
      "nobody",
      "a wrong token",
      "a name without the front's proof",
    ])
      expect([who, others[who]?.status]).toEqual([who, 401]);
    for (const [who, status] of [
      ["page", 200],
      ["script", 200],
      ["program", 404],
      ["manifest", 404],
    ] as const)
      expect([who, others[who]?.status]).toEqual([who, status]);
    // The whole number: an answer's random names can hold a part of it.
    for (const [who, { told }] of Object.entries(others))
      expect([
        who,
        told.includes(COMMIT),
        /0\.512\.3|0\.0\.0-dev/.test(told),
      ]).toEqual([who, false, false]);
  },
  60_000,
);

test("jig hub version asks for it", () => {
  expect(parseHubArgs(["version"])).toMatchObject({
    kind: "call",
    route: "hub.version",
  });
});
