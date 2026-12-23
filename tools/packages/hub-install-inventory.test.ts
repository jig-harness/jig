import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type Inventory,
  readInventory,
  reconcile,
} from "../hub-install/inventory.ts";

const example = fileURLToPath(
  new URL("../hub-install/inventory-example.json", import.meta.url),
);
const program = fileURLToPath(
  new URL("../hub-install/inventory.ts", import.meta.url),
);

type Changed = {
  -readonly [K in keyof Inventory]: Inventory[K] extends readonly (infer T)[]
    ? { -readonly [F in keyof T]: T[F] }[]
    : Inventory[K];
};

/** The example with every row that can be ready approved, then changed. */
function inventory(change: (draft: Changed) => void = () => undefined) {
  const draft = JSON.parse(readFileSync(example, "utf8")) as Changed;
  const { rows } = reconcile(readInventory(draft));
  for (const row of draft.repositories) {
    const found = rows.find((r) => r.repositoryId === row.repositoryId);
    if (found && row.wait === undefined) row.approvedRevision = found.revision;
  }
  change(draft);
  return reconcile(readInventory(draft));
}

function row(result: ReturnType<typeof reconcile>, repositoryId: string) {
  const found = result.rows.find((r) => r.repositoryId === repositoryId);
  if (!found) throw new Error(`no row for ${repositoryId}`);
  return found;
}

function binding(draft: Changed, repositoryId: string) {
  const found = draft.bindings.find((b) => b.repositoryId === repositoryId);
  if (!found) throw new Error(`no binding for ${repositoryId}`);
  return found;
}

test("two repositories with different trackers and publishers are ready once their revisions are approved", () => {
  const result = inventory();
  expect(row(result, "1001")).toMatchObject({ state: "ready", holds: [] });
  expect(row(result, "1002")).toMatchObject({ state: "ready", holds: [] });
  const unapproved = reconcile(
    readInventory(JSON.parse(readFileSync(example, "utf8"))),
  );
  expect(row(unapproved, "1001").holds).toEqual(["not-approved"]);
});

test("each repository is ready or says why it waits, also one that only a host holds", () => {
  const result = inventory();
  expect(result.rows.map((r) => [r.repositoryId, r.state, r.holds])).toEqual([
    ["1001", "ready", []],
    ["1002", "ready", []],
    ["1004", "waits", ["waits: its owner has not chosen a publisher"]],
    ["1003", "hold", ["not-in-inventory"]],
  ]);
});

test("overlapping hosts have one initial writer, and the operator confirms who stopped", () => {
  expect(row(inventory(), "1001")).toMatchObject({
    initialWriter: "builder-one",
    confirm: [
      "only builder-one writes until the first run is accepted",
      "earlier automation on builder-one is stopped",
      "earlier automation on builder-two is stopped",
    ],
  });
  const running = inventory((draft) => {
    for (const earlier of draft.registrations)
      if (earlier.host === "builder-two") earlier.stopped = false;
  });
  expect(row(running, "1001").holds).toEqual([
    "earlier-writer:builder-two",
    "approval-outdated",
  ]);
  const elsewhere = inventory((draft) => {
    for (const r of draft.repositories)
      if (r.repositoryId === "1001") r.initialWriter = "laptop";
  });
  expect(row(elsewhere, "1001").holds).toContain("initialWriter-ineligible");
});

test("a checkout that no earlier registration names is said to the operator", () => {
  expect(row(inventory(), "1002").confirm).toContain(
    "no earlier registration names it",
  );
});

const other = { instance: "linear.app", namespace: "team-other" };
test.each<[string, string, (draft: Changed) => void]>([
  [
    "missing",
    "binding-missing",
    (draft) => {
      draft.bindings = draft.bindings.filter((b) => b.repositoryId !== "1002");
    },
  ],
  [
    "of another publisher",
    "binding-conflict",
    (draft) => {
      binding(draft, "1002").publisher = "publisher-acme";
    },
  ],
  [
    "of another Hub",
    "binding-conflict",
    (draft) => {
      binding(draft, "1002").hub = "hub-other";
    },
  ],
  [
    "of another tracker",
    "binding-conflict",
    (draft) => {
      binding(draft, "1002").tracker = other;
    },
  ],
  [
    "recorded twice",
    "binding-conflict",
    (draft) => {
      draft.bindings.push({ ...binding(draft, "1002"), generation: 2 });
    },
  ],
  [
    "verified too long ago",
    "binding-stale",
    (draft) => {
      binding(draft, "1002").verifiedAt = "2030-01-01T11:59:59Z";
    },
  ],
  [
    "verified after the inventory",
    "binding-stale",
    (draft) => {
      binding(draft, "1002").verifiedAt = "2030-01-02T12:00:01Z";
    },
  ],
])("a binding %s holds its repository and no other", (_case, hold, change) => {
  const result = inventory(change);
  expect(row(result, "1002").state).toBe("hold");
  expect(row(result, "1002").holds).toContain(hold);
  expect(row(result, "1001").state).toBe("ready");
});

test("an approval ends with a changed fact and outlives a fresh read of the same binding", () => {
  const moved = inventory((draft) => {
    binding(draft, "1001").generation = 2;
  });
  expect(row(moved, "1001").holds).toEqual(["approval-outdated"]);
  const reread = inventory((draft) => {
    binding(draft, "1001").verifiedAt = "2030-01-02T11:30:00Z";
    draft.hosts.reverse();
  });
  expect(row(reread, "1001").state).toBe("ready");
});

test("an eligible host without a checkout holds the repository", () => {
  const result = inventory((draft) => {
    draft.hosts = draft.hosts.map((host) => ({
      ...host,
      checkouts: host.checkouts.filter(
        (c) => host.host !== "builder-two" || c.repositoryId !== "1001",
      ),
    }));
  });
  expect(row(result, "1001").holds).toContain("checkout-missing:builder-two");
});

test("a clone on every host gives a person nothing that was not granted", () => {
  const [before] = inventory().people;
  expect(before).toEqual({
    person: "developer-one",
    mayDiscover: ["github.com#1001", "github.com#1002"],
    worksOn: ["github.com#1001"],
    outsideGrant: [],
  });
  const cloned = { forge: "github.com", repositoryId: "1003" };
  const [after] = inventory((draft) => {
    draft.hosts = draft.hosts.map((host) => ({
      ...host,
      checkouts: [...host.checkouts, cloned],
    }));
    for (const person of draft.people)
      person.chosen = [...person.chosen, cloned];
  }).people;
  expect(after).toEqual({
    person: "developer-one",
    mayDiscover: ["github.com#1001", "github.com#1002"],
    worksOn: ["github.com#1001"],
    outsideGrant: ["github.com#1003"],
  });
});

test("a misspelled, missing or repeated entry is refused instead of read past", () => {
  const damaged = (change: (draft: Record<string, unknown>) => void) => {
    const draft = JSON.parse(readFileSync(example, "utf8"));
    change(draft);
    return () => readInventory(draft);
  };
  expect(damaged((d) => delete d.registrations)).toThrow(
    "inventory.registrations must be a list",
  );
  expect(damaged((d) => (d.binding = []))).toThrow('unknown field "binding"');
  expect(damaged((d) => (d.takenAt = "yesterday"))).toThrow("UTC time");
  expect(damaged((d) => (d.version = 2))).toThrow("version must be 1");
  expect(
    damaged((d) => {
      const rows = d.repositories as unknown[];
      rows.push(rows[0]);
    }),
  ).toThrow("twice");
});

test("the program prints the example's holds and exits 1 while one is open", () => {
  const run = (...args: string[]) =>
    Bun.spawnSync({
      cmd: [process.execPath, "--no-env-file", program, ...args],
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
  const shown = run(example);
  expectSpawnExit(shown, 1);
  expect(shown.stderr.toString()).toBe("");
  expect(shown.stdout.toString()).toContain("hold: not-in-inventory");
  expect(
    JSON.parse(run(example, "--json").stdout.toString()).rows,
  ).toHaveLength(4);
  expectSpawnExit(run(), 2);
});
