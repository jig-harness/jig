// How many workspaces a host prepares at once. A preparation checks the
// commit out and installs its dependencies as copies, gigabytes written in
// seconds, and two at once filled the disk's queue for everything else on the
// host. So a host prepares one at a time unless its owner says otherwise, and
// the next attempt waits for its turn.
import { describe, expect, test } from "bun:test";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { atMost } from "../../packages/dispatcher/src/turns.ts";

const never = new AbortController().signal;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("turns of at most a number", () => {
  test("give the next turn only once an earlier one ends", async () => {
    const take = atMost(1);
    const first = await take(never);
    let second: Disposable | undefined;
    const waiting = take(never).then((turn) => {
      second = turn;
    });
    await settled();
    expect(second).toBeUndefined();
    first[Symbol.dispose]();
    await waiting;
    expect(second).toBeDefined();
  });

  test("give as many at once as the number says, then in order", async () => {
    const take = atMost(2);
    const first = await take(never);
    await take(never);
    const got: string[] = [];
    const third = take(never).then((turn) => {
      got.push("third");
      return turn;
    });
    const fourth = take(never).then((turn) => {
      got.push("fourth");
      return turn;
    });
    await settled();
    expect(got).toEqual([]);
    first[Symbol.dispose]();
    (await third)[Symbol.dispose]();
    await fourth;
    expect(got).toEqual(["third", "fourth"]);
  });

  test("let one that is stopped while it waits leave the line", async () => {
    const take = atMost(1);
    const first = await take(never);
    const stop = new AbortController();
    const stopped = take(stop.signal);
    let after: Disposable | undefined;
    const next = take(never).then((turn) => {
      after = turn;
    });
    stop.abort(new Error("stopped"));
    await expect(stopped).rejects.toThrow("stopped");
    first[Symbol.dispose]();
    await next;
    expect(after).toBeDefined();
  });

  test("let one that goes ahead leave its own line when stopped, without dropping the rest", async () => {
    const take = atMost(1);
    const first = await take(never);
    const stop = new AbortController();
    const repair = take(stop.signal, true);
    let gotPickup: Disposable | undefined;
    const pickup = take(never, false).then((turn) => {
      gotPickup = turn;
      return turn;
    });
    stop.abort(new Error("stopped"));
    await expect(repair).rejects.toThrow("stopped");
    first[Symbol.dispose]();
    await Promise.race([
      pickup,
      settled().then(() => {
        throw new Error("The waiting pickup never got the next turn");
      }),
    ]);
    expect(gotPickup).toBeDefined();
    gotPickup?.[Symbol.dispose]();
  });

  test("give those that go ahead their turns first, in order", async () => {
    const take = atMost(1);
    const first = await take(never);
    const got: string[] = [];
    const wait = async (name: string, goesAhead: boolean) => {
      using _turn = await take(never, goesAhead);
      got.push(name);
    };
    const all = [
      wait("pickup 1", false),
      wait("repair 1", true),
      wait("pickup 2", false),
      wait("repair 2", true),
    ];
    first[Symbol.dispose]();
    await Promise.all(all);
    expect(got).toEqual(["repair 1", "repair 2", "pickup 1", "pickup 2"]);
  });

  test("refuse one that is stopped already, free or not", async () => {
    const take = atMost(1);
    const late = () => take(AbortSignal.abort(new Error("late")));
    await expect(late()).rejects.toThrow("late");
    await take(never);
    await expect(late()).rejects.toThrow("late");
  });

  test("give a turn back once, however often it is disposed", async () => {
    const take = atMost(1);
    const first = await take(never);
    first[Symbol.dispose]();
    first[Symbol.dispose]();
    await take(never);
    let third: Disposable | undefined;
    void take(never).then((turn) => {
      third = turn;
    });
    await settled();
    expect(third).toBeUndefined();
  });
});

describe("the host's preparations", () => {
  const base = {
    instance: "hub",
    state: "/tmp/jig-preparations-state",
    harness: {
      program: "/bin/true",
      manifestDigest: `sha256:${"0".repeat(64)}`,
      packageDigest: `sha256:${"0".repeat(64)}`,
    },
    repositories: {},
    execution: { model: "claude-sonnet-5-5", procedure: "do-item", minutes: 5 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
  };

  test("are one at a time unless the host says how many", () => {
    expect(parseHostConfig(base).preparations).toBe(1);
    expect(parseHostConfig({ ...base, preparations: 3 }).preparations).toBe(3);
  });

  test.each([0, -1, 1.5, 201, "2", null])("refuse %p", (preparations) => {
    expect(() => parseHostConfig({ ...base, preparations })).toThrow(
      '"preparations" is a whole number from 1 to 200',
    );
  });
});
