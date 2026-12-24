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

/** When these tests compare: an hour after the example's bindings were read. */
const NOW = "2030-01-02T12:00:00Z";
const compare = (value: unknown, now = NOW) =>
  reconcile(readInventory(value), Temporal.Instant.from(now));

type Changed = {
  -readonly [K in keyof Inventory]: Inventory[K] extends readonly (infer T)[]
    ? { -readonly [F in keyof T]: T[F] }[]
    : Inventory[K];
};

/** The example with every row that can be ready approved, then changed. */
function inventory(
  change: (draft: Changed) => void = () => undefined,
  now?: string,
) {
  const draft = JSON.parse(readFileSync(example, "utf8")) as Changed;
  const { rows } = compare(draft);
  for (const row of draft.repositories) {
    const found = rows.find((r) => r.repositoryId === row.repositoryId);
    if (found && row.wait === undefined) row.approvedRevision = found.revision;
  }
  change(draft);
  return compare(draft, now);
}

function row(result: ReturnType<typeof reconcile>, repositoryId: string) {
  const found = result.rows.find((r) => r.repositoryId === repositoryId);
  if (!found) throw new Error(`no row for ${repositoryId}`);
  return found;
}

function binding(draft: Changed, repositoryId: string, tracker = false) {
  const found = draft.bindings.find(
    (b) =>
      b.repositoryId === repositoryId &&
      (b.source === "repository") !== tracker,
  );
  if (!found) throw new Error(`no binding for ${repositoryId}`);
  return found;
}

test("two repositories with different trackers and publishers are ready once their revisions are approved", () => {
  const result = inventory();
  expect(row(result, "1001")).toMatchObject({ state: "ready", holds: [] });
  expect(row(result, "1002")).toMatchObject({ state: "ready", holds: [] });
  const unapproved = compare(JSON.parse(readFileSync(example, "utf8")));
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
  expect(row(running, "1001").confirm).toEqual([
    "only builder-one writes until the first run is accepted",
    "earlier automation on builder-one is stopped",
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
    "of the repository missing",
    "binding-missing:repository",
    (draft) => {
      const own = binding(draft, "1002");
      draft.bindings = draft.bindings.filter((b) => b !== own);
    },
  ],
  [
    "of the tracker missing",
    "binding-missing:tracker",
    (draft) => {
      const team = binding(draft, "1002", true);
      draft.bindings = draft.bindings.filter((b) => b !== team);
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
    "of the tracker at another Hub",
    "binding-conflict",
    (draft) => {
      binding(draft, "1002", true).hub = "hub-other";
    },
  ],
  [
    "of another tracker",
    "binding-conflict",
    (draft) => {
      binding(draft, "1002", true).source = other;
    },
  ],
  [
    "of the repository recorded twice",
    "binding-conflict",
    (draft) => {
      draft.bindings.push({ ...binding(draft, "1002"), generation: 2 });
    },
  ],
  [
    "of the tracker recorded twice",
    "binding-conflict",
    (draft) => {
      draft.bindings.push({ ...binding(draft, "1002", true), generation: 2 });
    },
  ],
  [
    "of the tracker verified too long ago",
    "binding-stale",
    (draft) => {
      binding(draft, "1002", true).verifiedAt = "2030-01-01T11:59:59Z";
    },
  ],
  [
    "verified later than now",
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

test("the issues of another repository on the same forge need a binding of their own", () => {
  const result = inventory((draft) => {
    for (const r of draft.repositories)
      if (r.repositoryId === "1001")
        r.tracker = { instance: "github.com", namespace: "1002" };
  });
  expect(row(result, "1001").holds).toContain("binding-missing:tracker");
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

test("an approved repository is held again once its binding was read too long ago", () => {
  expect(row(inventory(undefined, "2030-01-03T11:00:00Z"), "1001").state).toBe(
    "ready",
  );
  expect(
    row(inventory(undefined, "2030-01-03T11:00:01Z"), "1001").holds,
  ).toEqual(["binding-stale"]);
});

test("another clone on the same host ends the approval, and so does its removal", () => {
  const clone = { forge: "github.com", repositoryId: "1001" };
  const add = (draft: Changed) => {
    draft.hosts = draft.hosts.map((host) =>
      host.host === "builder-one"
        ? { ...host, checkouts: [...host.checkouts, clone] }
        : host,
    );
  };
  const two = row(inventory(add), "1001");
  expect(two.holds).toEqual(["approval-outdated"]);
  expect(two.confirm).toContain("builder-one has 2 checkouts of it");
  const one = inventory((draft) => {
    for (const r of draft.repositories)
      if (r.repositoryId === "1001") r.approvedRevision = two.revision;
  });
  expect(row(one, "1001").holds).toEqual(["approval-outdated"]);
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

test.each([
  "tracker",
  "publisher",
  "account",
  "payer",
  "initialWriter",
  "trialScope",
  "rollbackOwner",
] as const)("a repository without its %s is held", (field) => {
  const result = inventory((draft) => {
    for (const r of draft.repositories)
      if (r.repositoryId === "1001") delete r[field];
  });
  expect(row(result, "1001").state).toBe("hold");
  expect(row(result, "1001").holds).toContain(`${field}-missing`);
});

test("a repository with no host, or one that nobody read, is held", () => {
  const on = (hosts: readonly string[]) =>
    row(
      inventory((draft) => {
        for (const r of draft.repositories)
          if (r.repositoryId === "1001") r.hosts = hosts;
      }),
      "1001",
    ).holds;
  expect(on([])).toContain("host-missing");
  expect(on(["builder-one", "laptop"])).toContain("host-unknown:laptop");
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

test("a grant without the right to read work lets a person discover nothing", () => {
  const [person] = inventory((draft) => {
    for (const each of draft.people) each.capabilities = ["health.read"];
  }).people;
  expect(person).toEqual({
    person: "developer-one",
    mayDiscover: [],
    worksOn: [],
    outsideGrant: ["github.com#1001"],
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
  expect(damaged((d) => (d.bindingMaxAgeHours = "a day"))).toThrow(
    "a whole number",
  );
  expect(
    damaged((d) => {
      const [first] = d.bindings as { verifiedAt: string }[];
      if (first) first.verifiedAt = "yesterday";
    }),
  ).toThrow("UTC time");
  expect(
    damaged((d) => {
      const [first] = d.bindings as { source: unknown }[];
      if (first) first.source = "team";
    }),
  ).toThrow('source must be "repository" or a tracker');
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
  expect(shown.stdout.toString()).toContain(
    "may discover: acme/app, acme-labs/tools",
  );
  expect(shown.stdout.toString()).toContain("works on: acme/app");
  expect(shown.stdout.toString()).toContain(
    "first run: one issue labelled for the trial; way back: operator",
  );
  expect(
    JSON.parse(run(example, "--json").stdout.toString()).rows,
  ).toHaveLength(4);
  expectSpawnExit(run(), 2);
});
