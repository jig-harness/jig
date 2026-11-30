import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failed, ok } from "../../shared/outcome.ts";
import { probe, type ProbeForge } from "../lib/change-probe.ts";
import { readMachineConfig } from "../lib/machine-config.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});
it("wakes served pickups when an issue result's update timestamp advances, and remembers an unchanged issue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "served-probe-"));
  dirs.push(dir);
  const file = join(dir, "dispatch.yaml");
  writeFileSync(
    file,
    JSON.stringify({
      serve: [
        { name: "person", forge: ["person"], tracker: { github: "person" } },
      ],
      repositories: [{ path: "/tmp/repo", stages: ["pickup"] }],
    }),
  );
  const config = readMachineConfig(file);
  expect(config.ok).toBe(true);
  if (!config.ok || config.value === null) return;
  const machine = config.value;
  const clock = { at: Date.parse("2026-11-09T12:00:00Z"), now: () => clock.at };
  let updatedAt = new Date(clock.at).toISOString();
  const calls: string[][] = [];
  let down = false;
  const forge: ProbeForge = {
    slug: async () => ok("acme/web"),
    search: async (_slugs, since, pickups) => {
      calls.push([...pickups, since]);
      if (down) return failed("unreadable", "issue search unavailable");
      return ok({
        changed:
          pickups.length === 0
            ? []
            : [{ slug: "acme/web", number: 7, updatedAt }],
        open: [],
        unseen: [],
        calls: 1,
        cost: 1,
        remaining: 4999,
      });
    },
  };
  const wakes: string[] = [];
  const run = () =>
    probe(machine, true, {
      dir: join(dir, "state"),
      clock,
      forge,
      wake: async (path) => {
        wakes.push(path);
        return ok("woke");
      },
    });
  const first = await run();
  expect(first.ok && first.value.changes[0]?.what).toEqual([
    `#7 updated ${updatedAt}`,
  ]);
  expect(wakes).toEqual(["/tmp/repo"]);
  expect(calls.map((call) => call.slice(0, -1))).toEqual([["acme/web"]]);
  clock.at += 60_000;
  const second = await run();
  expect(second.ok && second.value.changes).toEqual([]);
  expect(wakes).toHaveLength(1);
  for (const change of ["later update", "another later update"]) {
    clock.at += 60_000;
    updatedAt = new Date(clock.at).toISOString();
    const next = await run();
    expect(next.ok && next.value.changes[0]?.what, change).toEqual([
      `#7 updated ${updatedAt}`,
    ]);
  }
  expect(wakes).toHaveLength(3);
  down = true;
  const failure = await run();
  expect(failure.ok).toBe(false);
  expect(wakes).toHaveLength(3);
  down = false;
  await probe({ ...machine, serve: [] }, false, {
    dir: join(dir, "state"),
    clock,
    forge,
    wake: async () => ok("unused"),
  });
  await probe(
    {
      ...machine,
      repositories: machine.repositories.map((r) => ({
        ...r,
        stages: ["rearm"],
      })),
    },
    false,
    { dir: join(dir, "state"), clock, forge, wake: async () => ok("unused") },
  );
  expect(calls.slice(-2).map((call) => call.slice(0, -1))).toEqual([[], []]);
});
