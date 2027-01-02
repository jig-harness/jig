// What a host says when the installed harness is not the one it was set up for:
// the reason, and the command that a person runs to put it right.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type HarnessRelease,
  incompatibility,
} from "../../packages/dispatcher/src/host/harness.ts";

const EXPECTED = `sha256:${"a".repeat(64)}`;
const OTHER = `sha256:${"b".repeat(64)}`;

const greeting = (harnessDigest: string, supportedWorkflows: string[]) => ({
  kind: "harness.handshake",
  payload: {
    harnessDigest,
    protocolVersion: 1,
    supportedWorkflows,
    ready: true,
  },
});
const refusal = (payload: object) => ({ kind: "error", payload });

/** Greet a stand-in harness that answers the handshake with `said`. With `later` another release is in force from its start on, whose harness says that. */
async function greeted(said: object, later?: object) {
  const directory = mkdtempSync(join(tmpdir(), "jig-harness-upgrade-"));
  try {
    const releases = [said, later ?? said].map((answer, at) => {
      const program = join(directory, `jig-${at}`);
      writeFileSync(
        program,
        `#!/bin/sh
read -r _
echo '${JSON.stringify({ v: 1, id: "answer", replyTo: "asked", ...answer })}'
while read -r _; do :; done
`,
      );
      chmodSync(program, 0o755);
      return {
        program,
        manifestDigest: at === 0 || later === undefined ? EXPECTED : OTHER,
        packageDigest: EXPECTED,
      };
    });
    let asked = 0;
    const [first, second] = releases as [HarnessRelease, HarnessRelease];
    return await incompatibility(
      () => Promise.resolve(asked++ === 0 ? first : second),
      directory,
      "pickup",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test.each([
  ["is another build", greeting(OTHER, ["pickup"]), OTHER],
  ["lacks the workflow", greeting(EXPECTED, ["ci.repair"]), "pickup"],
  ["answers something else", { kind: "other", payload: {} }, "handshake"],
  [
    "refuses the host's release itself",
    refusal({
      code: "version-incompatible",
      reason: "the caller expects another harness build",
    }),
    "the caller expects another harness build",
  ],
])(
  "a harness that %s is refused with the command to run",
  async (_, said, why) => {
    const refused = await greeted(said);
    expect(refused).toMatchObject({
      kind: "refused",
      code: "version-incompatible",
    });
    expect(refused?.reason).toContain(why);
    expect(refused?.reason).toContain("jig upgrade --release <folder>");
    expect(refused?.reason).toContain(
      "jig install --release <folder> --trust-key <file> --git <absolute path>",
    );
  },
);

test("a harness that another release replaced while it started is asked again, once", async () => {
  const replaced = refusal({
    code: "version-incompatible",
    reason: "the running harness is not the installed one",
  });
  expect(
    await greeted(replaced, greeting(EXPECTED, ["pickup"])),
  ).toBeUndefined();
  expect(
    await greeted(replaced, greeting(EXPECTED, ["ci.repair"])),
  ).toMatchObject({ reason: expect.stringContaining("pickup") });
});

test("a harness that fits is not refused", async () => {
  expect(await greeted(greeting(EXPECTED, ["pickup"]))).toBeUndefined();
});

test.each([
  ["another refusal", { code: "internal-defect", reason: "It broke" }],
  [
    "a coding tool that is away",
    {
      code: "version-incompatible",
      reason: "An installed coding tool is unavailable",
      details: { toolUnavailable: true },
    },
  ],
])("%s names no upgrade, which would not help", async (_, payload) => {
  const refused = await greeted(refusal(payload));
  expect(refused?.reason).toContain(payload.reason);
  expect(refused?.reason).not.toContain("jig upgrade");
});
