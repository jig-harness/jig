// Scope: carrying the versions a Hub kept itself into a registry: every
// version of every source lands with one branch update or not at all, a second
// run adds nothing, and a registry with another history is left as it is.
import { expect, test } from "bun:test";
import { followOn, type SourceHistory } from "../extension.ts";
import type { GitRefStore } from "../git-ref-store.ts";
import {
  type ModeRecord,
  parseModeRecord,
  serializeModeRecord,
  serializeOrgDefault,
} from "../mode-record.ts";
import { isRefusal } from "../refusals.ts";
import type { SourceSubject } from "../subjects.ts";
import {
  BRANCH,
  delegate,
  FORK,
  manualClock,
  refused,
  REPO,
  REPO_PATH,
  seededStore,
  seededTrackerStore,
  service,
  START_MS,
  TRACKER,
} from "./fixtures.ts";

/** A team as a Hub binds it that does not look at its name. */
const TEAM_BINDING = {
  targetRepository: { forgeId: "github.com", ownerId: "9001", repoId: "4001" },
  namespaceKey: "team-1",
  namespaceName: "team-1",
};

/** What another registry holds after `hub-a` bound, removed and bound again. */
async function kept(subject: SourceSubject): Promise<SourceHistory> {
  const clock = manualClock();
  const bindings = service(
    await (subject.kind === "tracker" ? seededTrackerStore() : seededStore()),
    clock,
  );
  const bind = () =>
    bindings.activate(subject, {
      instanceId: "hub-a",
      unresolvedSends: 0,
      ...(subject.kind === "tracker" ? { trackerBinding: TEAM_BINDING } : {}),
    });
  await bind();
  clock.advance(10);
  await bindings.remove(subject, {
    instanceId: "hub-a",
    expectedGeneration: 1,
    unresolvedSends: 0,
    drainedRemoval: { authorizedBy: "operator", drainedAtMs: START_MS + 5 },
  });
  clock.advance(10);
  await bind();
  const records = await bindings.history(subject);
  if (isRefusal(records)) throw new Error(records.reason);
  expect(records.map(({ authorityGeneration }) => authorityGeneration)).toEqual(
    subject.kind === "tracker" ? [0, 1, 2, 3] : [1, 2, 3],
  );
  return { subject, records };
}

const versionsAt = async (store: GitRefStore, path: string) => {
  const versions: ModeRecord[] = [];
  let at = await store.readRef(BRANCH);
  while (at) {
    const text = await store.readFile(at, path);
    if (text) {
      const parsed = parseModeRecord(text);
      if (parsed.ok) versions.unshift(parsed.value);
    }
    at = (await store.readCommit(at)).parents[0] ?? null;
  }
  return versions
    .map(serializeModeRecord)
    .filter((v, i, all) => v !== all[i - 1]);
};

test("every version of every source lands with one branch update", async () => {
  const store = await seededTrackerStore();
  let updates = 0;
  const counted = delegate(store, {
    updateRef: (branch, next, expected) => {
      updates += 1;
      return store.updateRef(branch, next, expected);
    },
  });
  const histories = [await kept(REPO), await kept(TRACKER)];
  const bindings = service(counted, manualClock(START_MS + 1_000));

  expect(await bindings.extend(histories)).toEqual({ added: 6 });
  expect(updates).toBe(1);
  for (const { subject } of histories)
    expect(await bindings.verify(subject)).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-a",
      authorityGeneration: 3,
      ...(subject.kind === "tracker" ? { trackerBinding: TEAM_BINDING } : {}),
    });
  expect(await versionsAt(store, REPO_PATH)).toEqual(
    (histories[0]?.records ?? []).map(serializeModeRecord),
  );

  expect(await bindings.extend(histories)).toEqual({ added: 0 });
  expect(updates).toBe(1);
});

test("a writer that ends before the update leaves nothing, and one that ends after it left all", async () => {
  const store = await seededStore();
  const histories = [await kept(REPO), await kept(FORK)];
  const head = await store.readRef(BRANCH);
  const ending = (lands: boolean) =>
    service(
      delegate(store, {
        async updateRef(branch, next, expected) {
          if (lands) await store.updateRef(branch, next, expected);
          throw new Error("the writer ended here");
        },
      }),
    );
  expect(await ending(false).extend(histories)).toMatchObject(
    refused("registry-update-failed"),
  );
  expect(await store.readRef(BRANCH)).toBe(head);
  expect(await service(store).verify(REPO)).toMatchObject({
    mode: "unmanaged",
    proof: "verified-absence",
  });

  expect(await ending(true).extend(histories)).toEqual({ added: 6 });
  expect(await service(store).extend(histories)).toEqual({ added: 0 });
});

test("a registry that already holds the first versions gets only the later ones", async () => {
  const store = await seededStore();
  const history = await kept(REPO);
  const first = { ...history, records: history.records.slice(0, 1) };
  const bindings = service(store);
  expect(await bindings.extend([first])).toEqual({ added: 1 });
  expect(await bindings.extend([history])).toEqual({ added: 2 });
});

test("a registry with another history is refused and left as it is", async () => {
  const store = await seededStore();
  const other = service(store);
  await other.activate(REPO, { instanceId: "hub-b", unresolvedSends: 0 });
  const head = await store.readRef(BRANCH);
  expect(
    await other.extend([await kept(FORK), await kept(REPO)]),
  ).toMatchObject(refused("registry-disagrees"));
  expect(await store.readRef(BRANCH)).toBe(head);
});

test("a broken history, or a repository the registry declares never enrolled, is not written", async () => {
  const history = await kept(REPO);
  const store = await seededStore();
  // The first version is missing, so the next one links to nothing here.
  const broken = { ...history, records: history.records.slice(1) };
  expect(await service(store).extend([broken])).toMatchObject(
    refused("registry-disagrees"),
  );
  // The first version links, and a later one does not.
  const [bound, , again] = history.records;
  const torn = {
    ...history,
    records: [bound, again].filter((record) => record !== undefined),
  };
  expect(await service(store).extend([torn])).toMatchObject(
    refused("history-disputed"),
  );
  expect(await versionsAt(store, REPO_PATH)).toEqual([]);
  const declared = await seededStore({
    "org-default.json": serializeOrgDefault({
      schemaVersion: 1,
      mode: "unmanaged",
      neverEnrolled: true,
      updatedAtMs: START_MS,
      priorDigest: null,
    }),
  });
  expect(await service(declared).extend([history])).toMatchObject(
    refused("namespace-never-enrolled"),
  );
});

test("another subject's change between the read and the update is carried along", async () => {
  const store = await seededStore();
  const history = await kept(REPO);
  let first = true;
  const contended = delegate(store, {
    async updateRef(branch, next, expected) {
      if (first) {
        first = false;
        await service(store).activate(FORK, {
          instanceId: "hub-a",
          unresolvedSends: 0,
        });
      }
      return store.updateRef(branch, next, expected);
    },
  });
  expect(await service(contended).extend([history])).toEqual({ added: 3 });
  expect(await service(store).verify(FORK)).toMatchObject({ mode: "managed" });
});

test("only versions that follow the last one held are new", async () => {
  const { records } = await kept(REPO);
  expect(followOn([], records)).toEqual(records);
  expect(followOn(records.slice(0, 2), records)).toEqual(records.slice(2));
  expect(followOn(records, records.slice(0, 2))).toBeNull();
});
