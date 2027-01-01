// Scope: the whole Hub installer on a machine where it has never run. Two
// walks, each on a fresh Ubuntu 24.04 of its own: twice from a clone, with the
// isolation proof of the installed services, and once through a power cut in
// the middle of the protected install. Slow and heavy, so it runs only where
// JIG_HUB_INSTALL_MACHINE is set (.github/workflows/hub-install-machine.yml).
// There, whatever keeps it from running is a failure, never a skip.
// The small checks above the walks run everywhere.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkedImage,
  type Machine,
  requireKvm,
} from "../hub-install-machine/machine.ts";
import { prepare, type Prepared } from "../hub-install-machine/prepared.ts";

// Both together stay below the hour that the workflow has.
const WALK_MS = 24 * 60_000;
const walk = test.skipIf(!process.env.JIG_HUB_INSTALL_MACHINE);

test("a host without /dev/kvm is told so in one sentence", () => {
  expect(() => requireKvm("/nonexistent/kvm")).toThrow(
    "This walk starts a virtual machine and needs /nonexistent/kvm, which is missing here or not open to this account.",
  );
});

test("an image with another sum is refused and not kept", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-machine-image-"));
  try {
    const file = join(dir, "ubuntu.img");
    writeFileSync(file, "abc");
    const url = "https://example.invalid/ubuntu.img";
    // The sum of "abc", from the standard's own examples.
    const sha256 =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(await checkedImage(dir, { url, sha256 })).toBe(file);
    await expect(
      checkedImage(dir, { url, sha256: "0".repeat(64) }),
    ).rejects.toThrow("It was not started.");
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let prepared: Promise<Prepared> | undefined;
const ready = () => {
  prepared ??= prepare(process.env.JIG_HUB_INSTALL_MACHINE_DIR);
  return prepared;
};
afterAll(async () => {
  // A preparation that failed has cleaned up, and its test has said why.
  const made = await prepared?.catch(() => undefined);
  await made?.remove();
});

/** Run a script in the machine and show its output when it fails. */
async function passes(
  machine: Machine,
  script: string,
  minutes: number,
  ...args: readonly string[]
): Promise<string> {
  const { exitCode, output } = await machine.run(script, minutes, ...args);
  if (exitCode !== 0)
    throw new Error(`${script} ended with ${exitCode}:\n${output}`);
  return output;
}

/** Run the installer to its end. It reads the binding back from the Hub, and
 * says so in its last answer. */
async function installs(machine: Machine): Promise<void> {
  const said = await passes(machine, "install.sh", 10);
  expect(said, "acme/app is not bound to the Hub").toContain(
    '"sourceBound":true',
  );
}

/** The files that a second run must leave as they are. */
const SETTINGS = [
  "/etc/jig/front.json",
  "/etc/jig/hub.json",
  "/etc/systemd/system/jig-front.service",
  "/etc/systemd/system/jig-hub.service",
  "/var/lib/jig-agents/.jig/dispatcher/publisher.json",
  "/var/lib/jig-agents/.jig/harness/installation.json",
  "/var/lib/jig-agents/host.json",
];

function expectInstalled(settings: string): void {
  const files = settings.trim().split("\n");
  for (const file of SETTINGS)
    expect(files.filter((line) => line.endsWith(` ${file}`))).toHaveLength(1);
}

walk(
  "the installer sets up a fresh machine, changes nothing the second time, and keeps the agents apart",
  async () => {
    const { commit, fresh, timed } = await ready();
    const machine = await timed("a fresh machine, started", () =>
      fresh("whole"),
    );
    await timed("the installer, first run", () => installs(machine));
    const first = await passes(machine, "settings.sh", 1);
    expectInstalled(first);

    await timed("the installer, second run", () => installs(machine));
    expect(await passes(machine, "settings.sh", 1)).toBe(first);

    const proof = await timed("the isolation proof", () =>
      passes(machine, "isolation-proof.sh", 5, commit),
    );
    expect(proof).toMatch(/^ *1 pass$/m);
    expect(proof).toMatch(/^ *0 fail$/m);
    expect(proof).not.toMatch(/^ *\d+ skip$/m);

    // The steps after today's installer (#4650) go on from here, on this same
    // machine: access for a person, the join, the agents' service, one
    // Dispatch to a draft pull request, and the renewal with a moved clock.
  },
  WALK_MS,
);

walk(
  "the same command completes an install that a power cut stopped in its protected copy",
  async () => {
    const { commit, fresh, timed } = await ready();
    const machine = await timed("a second fresh machine, started", () =>
      fresh("cut"),
    );
    await timed(
      "the installer, held in its copy, and the power cut",
      async () => {
        await passes(machine, "stop-in-copy.sh", 10, commit);
        await machine.cutPower();
      },
    );
    await timed("the machine, started again", () => machine.start());
    await passes(machine, "after-cut.sh", 1, commit);

    await timed("the installer, after the cut", () => installs(machine));
    expectInstalled(await passes(machine, "settings.sh", 1));
  },
  WALK_MS,
);
