import { afterEach, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DIAGNOSTIC_CHARS,
  diagnostic,
  OMITTED,
  omissions,
} from "../lib/runtime/process-diagnostic.ts";
import { runProcessEntry } from "../lib/runtime/process-entry.ts";
import { offerProcessRequest } from "../lib/runtime/process-ipc.ts";
import {
  retireLaunchdJob,
  submitServiceCommand,
} from "../lib/runtime/process-service.ts";
import { type World, world } from "./fixtures.ts";
import { dispatchState, earlierRecord } from "./launch-fixtures.ts";

const SECRET = "fixture-auth-value-0123456789";
const CONFIG_DIR = "/accounts/fixture-account-config";
const request = (env: Record<string, string>) => ({
  id: "20261030T200000Z-01234567",
  token: "fixture-launch-token-abcdef",
  workspace: "/ws/0",
  env,
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const step of cleanup.splice(0)) step();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "process-failures-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixtureWorld(): World {
  const w = world();
  cleanup.push(() => w.close());
  return w;
}

it("records a failing scheduler's diagnostic beside its exit number, without the run's environment", async () => {
  // A scheduler that refuses the run, and repeats what it was given.
  const scheduler = [
    process.execPath,
    "-e",
    `console.error("Failed to start transient service unit: Unit jig-run-x.service already exists.\\nenv: GH_TOKEN=${SECRET} CLAUDE_CONFIG_DIR=${CONFIG_DIR}"); process.exit(4)`,
  ];
  const submitted = await submitServiceCommand(
    scheduler,
    "20261030T200000Z-01234567",
    10_000,
    omissions({ GH_TOKEN: SECRET, LANG: "C" }, CONFIG_DIR),
  );
  expect(submitted.ok).toBe(false);
  expect(submitted.detail).toStartWith("service submission: ");
  expect(submitted.detail).toContain("(exit 4)");
  expect(submitted.detail).toContain(
    "Failed to start transient service unit: Unit jig-run-x.service already exists.",
  );
  expect(submitted.detail).not.toContain(SECRET);
  expect(submitted.detail).not.toContain(CONFIG_DIR);
  expect(submitted.detail).not.toContain("\n");
});

it("bounds a diagnostic to one line and leaves out the values it is told to", () => {
  const long = `${"x".repeat(DIAGNOSTIC_CHARS * 2)}\n${SECRET}`;
  const line = diagnostic(long, [SECRET]);
  expect(line.length).toBe(DIAGNOSTIC_CHARS);
  expect(line).not.toContain("\n");
  expect(diagnostic(`value ${SECRET} here`, omissions({ A: SECRET }))).toBe(
    `value ${OMITTED} here`,
  );
  expect(diagnostic("short abc123", omissions({ A: "abc123" }))).toBe(
    "short [omitted]",
  );
  expect(
    diagnostic("could not start C service", omissions({ LANG: "C" })),
  ).toBe("could not start [omitted] service");
  expect(diagnostic("SECRET=opaque-value", ["C"])).toBe("[redacted]");
  expect(diagnostic("abcdefghSECRET=opaque", ["abcdefghSECRET=opaque"])).toBe(
    "[redacted]",
  );
  expect(diagnostic("abcdefghijk", ["abcdefgh", "defghijk"])).toBe(OMITTED);
});

it("names request preparation when the request cannot be prepared, without its contents", async () => {
  const huge = `${SECRET}${"y".repeat(1024 * 1024)}`;
  const offered = await offerProcessRequest(request({ GH_TOKEN: huge }), 5_000);
  expect(offered.ok).toBe(false);
  if (offered.ok) return;
  expect(offered.failure.code).toBe("process-request-too-large");
  expect(offered.failure.reason).toStartWith("request preparation: ");
  expect(offered.failure.reason).not.toContain(SECRET);
});

it.skipIf(process.platform === "win32")(
  "names socket binding and the system's diagnostic when the socket cannot listen",
  async () => {
    const dir = scratch();
    const offered = await offerProcessRequest(
      request({ GH_TOKEN: SECRET }),
      5_000,
      () => ({ address: join(dir, "absent", "request.sock") }),
    );
    expect(offered.ok).toBe(false);
    if (offered.ok) return;
    expect(offered.failure.code).toBe("process-ipc-unavailable");
    expect(offered.failure.reason).toStartWith(
      "socket binding: could not listen for the process runtime bootstrap: ",
    );
    // Bun 1.5 reports a net.Unix socket that cannot bind in a missing
    // directory as either ENOENT or a permission error, so both are accepted.
    expect(offered.failure.reason).toMatch(
      /ENOENT|EACCES|no such file|permission denied/i,
    );
    expect(offered.failure.reason).not.toContain(SECRET);
  },
);

it("names socket binding when no socket address can be made", async () => {
  const offered = await offerProcessRequest(
    request({ GH_TOKEN: SECRET }),
    5_000,
    () => {
      throw Object.assign(new Error("no space left on device"), {
        code: "ENOSPC",
      });
    },
  );
  expect(offered.ok).toBe(false);
  if (offered.ok) return;
  expect(offered.failure.reason).toBe(
    "socket binding: could not offer the process launch environment: ENOSPC: no space left on device",
  );
});

/** What the bootstrap reported on its error stream. */
async function entryReport(
  run: () => Promise<number>,
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });
  try {
    return { code: await run(), lines };
  } finally {
    spy.mockRestore();
  }
}

it.skipIf(process.platform !== "linux")(
  "names wrapper startup and the connection's diagnostic when the request cannot be read",
  async () => {
    const w = fixtureWorld();
    const record = earlierRecord(w, {
      id: "20261030T200000Z-01234567",
      account: "example",
      runtime: "process",
    });
    const { code, lines } = await entryReport(() =>
      runProcessEntry(join(w.root, "absent.sock"), record.id, dispatchState(w)),
    );
    expect(code).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(
      "jig dispatch process: wrapper startup: the launch request could not be verified: ",
    );
    expect(lines[0]).toMatch(/ENOENT|no such file/i);
  },
);

it.skipIf(process.platform !== "linux")(
  "names wrapper startup when the checked wrapper cannot start, without the run's environment",
  async () => {
    const w = fixtureWorld();
    const missing = join(w.root, "removed-workspace");
    const record = earlierRecord(w, {
      id: "20261030T200000Z-01234567",
      account: "example",
      runtime: "process",
      workspace: { id: "repo-1::/ws/0", path: missing },
    });
    const offered = await offerProcessRequest(
      {
        id: record.id,
        token: record.token,
        workspace: missing,
        env: { GH_TOKEN: SECRET, CLAUDE_CONFIG_DIR: CONFIG_DIR },
      },
      5_000,
    );
    if (!offered.ok) throw new Error(offered.failure.reason);
    try {
      const { code, lines } = await entryReport(() =>
        runProcessEntry(offered.value.address, record.id, dispatchState(w)),
      );
      expect(code).not.toBe(0);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^jig dispatch process: wrapper startup: the checked wrapper (did not start|could not be prepared): \S/,
      );
      expect(lines[0]).not.toContain(SECRET);
      expect(lines[0]).not.toContain(CONFIG_DIR);
    } finally {
      offered.value.close();
    }
  },
);

/** A launchctl whose `bootout` and `print` answer as given. */
function fakeLaunchctl(
  bootout: { code: number; says: string },
  printCode: number,
): string {
  const path = join(scratch(), "launchctl");
  writeFileSync(
    path,
    `#!/bin/sh
case "$1" in
  bootout) echo '${bootout.says}' >&2; exit ${bootout.code} ;;
  print) exit ${printCode} ;;
esac
exit 64
`,
  );
  chmodSync(path, 0o755);
  return path;
}

it.skipIf(process.platform === "win32")(
  "retires a job launchd no longer holds whatever its diagnostic says",
  async () => {
    const reworded = fakeLaunchctl(
      { code: 3, says: "Boot-out failed: 3: No such process" },
      113,
    );
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, reworded)).toBe(null);
    const removed = fakeLaunchctl({ code: 0, says: "" }, 0);
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, removed)).toBe(null);
  },
);

it.skipIf(process.platform === "win32")(
  "reads bootout's wording only when launchd cannot say whether it holds the job",
  async () => {
    const unanswered = fakeLaunchctl(
      { code: 3, says: "Could not find service in domain" },
      5,
    );
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, unanswered)).toBe(
      null,
    );
    expect(
      await retireLaunchdJob("gui/501/jig-run-x", 5, unanswered, ["Could"]),
    ).toBe(null);
    const echoed = fakeLaunchctl(
      { code: 3, says: "environment: Could not find service in domain" },
      5,
    );
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, echoed)).toStartWith(
      "job retirement: the completed launchd job could not be removed (exit 3) nor its absence confirmed",
    );
    const unknown = fakeLaunchctl(
      { code: 3, says: "Boot-out failed: 3: No such process" },
      5,
    );
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, unknown)).toBe(
      "job retirement: the completed launchd job could not be removed (exit 3) nor its absence confirmed (print: exit 5): Boot-out failed: 3: No such process",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "names job retirement and launchd's diagnostic when a held job cannot be removed",
  async () => {
    const held = fakeLaunchctl(
      { code: 5, says: "Boot-out failed: 5: Input/output error" },
      0,
    );
    expect(await retireLaunchdJob("gui/501/jig-run-x", 5, held)).toBe(
      "job retirement: the completed launchd job could not be removed (exit 5): Boot-out failed: 5: Input/output error",
    );
  },
);
