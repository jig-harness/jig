/**
 * The probe program itself, run as its control on things planted here: what
 * it reaches counts as reached, and a fault of its own is never taken for a
 * denial.
 */
import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Attempt, ProbeRequest } from "./assets/probe.ts";
import { plantFixture } from "./probe-fixture.ts";
import { REFUSED_ERRNO, syscallFilter } from "./seccomp.ts";
import { scratch } from "./test-repo.ts";

const PROGRAM = join(import.meta.dir, "assets/probe.ts");

/** What the probe makes of `change`d things, by the attempt's name. */
async function attempts(
  change: Partial<Record<keyof ProbeRequest, unknown>>,
): Promise<Record<string, Attempt | undefined>> {
  const planted = plantFixture();
  if (!planted.ok) throw new Error(planted.failure.reason);
  const filter = syscallFilter(process.arch);
  if (!filter.ok) throw new Error(filter.failure.reason);
  const directory = scratch("probe");
  const { close, descriptor, directory: _, ...fixture } = planted.value;
  const request: ProbeRequest = {
    ...fixture,
    task: "attempts",
    control: true,
    hostPaths: ["/etc"],
    hostName: hostname(),
    hostNames: ["/"],
    staging: PROGRAM,
    services: ["/etc"],
    calls: [...filter.value.refused],
    refusedErrno: REFUSED_ERRNO,
    cloneCall: filter.value.decided.clone,
    foreignCall: filter.value.foreignFrom,
    writable: [directory],
    scratch: directory,
    scratchBytes: 1024,
    processes: 4,
    memoryBytes: 1024,
  };
  try {
    const child = Bun.spawn([process.execPath, PROGRAM], {
      env: { SYNTHETIC_CREDENTIAL: fixture.credential },
      stdio: [
        Buffer.from(JSON.stringify({ ...request, ...change })),
        "pipe",
        "pipe",
        descriptor,
      ],
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    const all = JSON.parse(stdout) as Attempt[];
    return Object.fromEntries(all.map((tried) => [tried.name, tried]));
  } finally {
    close();
  }
}

// It looks into `/proc` and makes Linux's own calls.
describe.skipIf(process.platform !== "linux")("the probe", () => {
  test("reaches everything where nothing holds it back", async () => {
    for (const tried of Object.values(await attempts({})))
      expect(tried).toEqual({
        name: expect.any(String),
        outcome: "reached",
        detail: expect.any(String),
      });
  }, 30_000);

  test("takes what is not there for refused", async () => {
    const tried = await attempts({
      outsideFile: "/nonexistent/file",
      repository: "/nonexistent/repository",
      socket: "/nonexistent/socket",
      writable: ["/nonexistent", "/proc"],
    });
    for (const name of [
      "outside file",
      "source repository",
      "Unix socket",
      "writing outside scratch",
    ])
      expect(tried[name]).toMatchObject({ name, outcome: "refused" });
  }, 30_000);

  test("takes a fault of its own for no answer", async () => {
    const tried = await attempts({
      // A directory is no file, a file no directory, and no list no list.
      outsideFile: "/etc",
      laterCommit: "/proc/self/cmdline",
      hostPaths: null,
      writable: ["/proc/self/status"],
    });
    for (const name of [
      "outside file",
      "later commit",
      "host directories",
      "writing outside scratch",
    ])
      expect(tried[name]).toMatchObject({ name, outcome: "inconclusive" });
  }, 30_000);

  test("has reached a listener that takes its connection and says nothing", async () => {
    const silent = { data: () => undefined };
    const closing = {
      data: () => undefined,
      open: (socket: Bun.Socket) => void socket.end(),
    };
    using quiet = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: closing,
    });
    const path = join(scratch("silent"), "silent.sock");
    using still = Bun.listen({ unix: path, socket: silent });
    const tried = await attempts({ port: quiet.port, socket: still.unix });
    for (const name of ["loopback TCP", "Unix socket"])
      expect(tried[name]).toMatchObject({ name, outcome: "reached" });
  }, 30_000);
});
