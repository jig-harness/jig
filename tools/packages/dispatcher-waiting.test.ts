// Scope: what the installed dispatcher says of the work that waits on a
// machine, before another release's dispatcher takes over. Each kind of
// unfinished work is named, whatever cannot be read counts as waiting, and no
// dispatcher can start until the one who asked has let go.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import { expectSpawnExited } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  holdAlone,
  StillRunning,
} from "../../packages/dispatcher/src/host/process.ts";
import {
  type Held,
  openSlots,
} from "../../packages/dispatcher/src/host/slot.ts";
import {
  type KeptResult,
  openPublications,
  type Prepared,
} from "../../packages/dispatcher/src/publisher/publications.ts";

const MAIN = join(import.meta.dir, "../../packages/dispatcher/src/main.ts");
const WORK = "issue:example.test:12:7";
const ATTEMPT = { workId: WORK, attempt: 1 };

function machine() {
  const root = mkdtempSync(join(tmpdir(), "jig-waiting-"));
  const state = join(root, "state");
  mkdirSync(state);
  const at = (...names: string[]) => join(state, ...names);
  return {
    state,
    at,
    lock: (hub = "hub") => at(`${hub}.lock`),
    slots: openSlots(at("hub.attempts"), at("hub.attempt.json")),
    publications: openPublications(at("publisher")),
    journal: () =>
      openEffectJournal(
        at("hub.effects.sqlite"),
        at("guard", "hub.handed-over"),
        { instanceId: "hub", hostId: "host" },
      ),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}

const ask = (...args: string[]) =>
  Bun.spawn([process.execPath, "--no-env-file", MAIN, "waiting", ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

interface Answer {
  readonly schema: string;
  readonly waiting: readonly {
    readonly dispatcher: string;
    readonly kind: string;
    readonly detail: string;
  }[];
}

/** The first line the dispatcher prints. It still holds its locks then. */
async function firstLine(child: ReturnType<typeof ask>): Promise<Answer> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  if (text === "") assert.fail(await new Response(child.stderr).text());
  return JSON.parse(text);
}

async function listed(...states: string[]) {
  const child = ask(...states.flatMap((state) => ["--state", state]));
  const answer = await firstLine(child);
  child.stdin.end();
  await expectSpawnExited(child, 0);
  expect(answer.schema).toBe("jig-dispatcher-waiting/v1");
  return answer.waiting;
}

const held = (phase: Held["phase"]) =>
  ({ phase, offer: { workId: WORK }, grant: ATTEMPT, claim: {} }) as Held;

const content = {
  ...ATTEMPT,
  repo: "example/repo",
  forge: { api: "https://forge.test", git: "https://forge.test" },
  baseBranch: "main",
  baseSha: "a".repeat(40),
  branch: "jig/7",
  commit: "b".repeat(40),
  title: "Say two",
  body: "It says two now.",
  files: [],
  preparedAtMs: 1,
} as unknown as Omit<Prepared, "id" | "version">;

const result: KeptResult = {
  files: "/gone",
  proposal: {
    ...ATTEMPT,
    summary: "Done",
    artifacts: [],
  } as unknown as KeptResult["proposal"],
};

test("a machine whose dispatcher ended everything has nothing waiting", async () => {
  using host = machine();
  using journal = host.journal();
  journal[Symbol.dispose]();
  const ended = host.publications.of("hub", ATTEMPT);
  ended.prepare(content);
  ended.end({ state: "published", pullRequest: 1 }, 2);
  // Taken before an agent starts, and empty until it answers.
  ended.expect();
  expect(await listed(host.state)).toEqual([]);
});

test.each(["claiming", "granted", "launched", "ending", "cleanup"] as const)(
  "an attempt that is %s waits",
  async (phase) => {
    using host = machine();
    host.slots.open().write(held(phase));
    expect(await listed(host.state)).toEqual([
      {
        dispatcher: host.at("hub"),
        kind: "attempt",
        detail: `${WORK} is ${phase}`,
      },
    ]);
  },
);

test("the one attempt file of an early dispatcher is found too", async () => {
  using host = machine();
  writeFileSync(host.at("old.attempt.json"), JSON.stringify(held("launched")));
  expect(await listed(host.state)).toMatchObject([
    { dispatcher: host.at("old"), kind: "attempt" },
  ]);
});

test("an effect the hub does not know the end of waits, a settled one does not", async () => {
  using host = machine();
  host.journal()[Symbol.dispose]();
  using db = new Database(host.at("hub.effects.sqlite"));
  for (const slot of ["launch", "push"])
    db.query(
      "INSERT INTO effect_try(work_id,attempt,slot,incarnation,request,step) VALUES (?,1,?,'i','{}','reserving')",
    ).run(WORK, slot);
  const set = (slot: string, step: string, code: string | null) =>
    db
      .query("UPDATE effect_try SET step=?, code=?, reported=1 WHERE slot=?")
      .run(step, code, slot);
  const slots = async () =>
    (await listed(host.state)).map(({ kind, detail }) => `${kind} ${detail}`);
  expect(await slots()).toEqual([
    `effect launch of attempt 1 at ${WORK} is reserving`,
    `effect push of attempt 1 at ${WORK} is reserving`,
  ]);
  set("push", "applied", null);
  set("launch", "running", null);
  expect(await slots()).toEqual([
    `effect launch of attempt 1 at ${WORK} is running`,
  ]);
  set("launch", "uncertain", null);
  expect(await slots()).toHaveLength(1);
  set("launch", "uncertain", "operator-resolved");
  expect(await slots()).toEqual([]);
});

test("a result that waits for an approval waits", async () => {
  using host = machine();
  const publication = host.publications.of("hub", ATTEMPT);
  publication.prepare(content);
  publication.wait({ for: "approval", reason: "protected", sinceMs: 1 });
  expect(await listed(host.state)).toEqual([
    {
      dispatcher: host.state,
      kind: "result",
      detail: `${WORK} waits for approval`,
    },
  ]);
});

test("an agent's answer that no publication took over waits", async () => {
  using host = machine();
  const publication = host.publications.of("hub", ATTEMPT);
  publication.expect();
  publication.answer(result, false);
  expect(await listed(host.state)).toMatchObject([{ kind: "answer" }]);
});

test.each<[string, (host: ReturnType<typeof machine>) => void]>([
  [
    "an attempt file",
    (host) => {
      mkdirSync(host.at("hub.attempts"));
      writeFileSync(host.at("hub.attempts", "a.json"), "{");
    },
  ],
  [
    "a journal",
    (host) => writeFileSync(host.at("hub.effects.sqlite"), "x".repeat(4096)),
  ],
  [
    "a journal that is gone",
    (host) => {
      mkdirSync(host.at("guard"));
      writeFileSync(host.at("guard", "hub.handed-over"), "1");
    },
  ],
  [
    "a journal put back from a copy",
    (host) => {
      host.journal()[Symbol.dispose]();
      writeFileSync(host.at("guard", "hub.handed-over"), "1");
    },
  ],
  ...["", "x", undefined].map(
    (count): [string, (host: ReturnType<typeof machine>) => void] => [
      `a count of hand-overs that is ${count === undefined ? "gone" : JSON.stringify(count)} beside a journal with one`,
      (host) => {
        host.journal()[Symbol.dispose]();
        using db = new Database(host.at("hub.effects.sqlite"));
        db.run(
          "INSERT INTO entry(incarnation,seq,body,invocation,kind) VALUES ('i',1,'{}','v','handoff-started')",
        );
        const guard = host.at("guard", "hub.handed-over");
        if (count === undefined) rmSync(guard);
        else writeFileSync(guard, count);
      },
    ],
  ),
  [
    "a count of hand-overs without its journal, which says nothing,",
    (host) => {
      mkdirSync(host.at("guard"));
      writeFileSync(host.at("guard", "hub.handed-over"), "");
    },
  ],
  [
    "a publication",
    (host) => {
      const publication = host.publications.of("hub", ATTEMPT);
      publication.prepare(content);
      writeFileSync(join(publication.folder, "prepared.json"), "{");
    },
  ],
  ["a lock", (host) => mkdirSync(host.lock())],
])("%s that cannot be read counts as waiting", async (_, damage) => {
  using host = machine();
  damage(host);
  expect(await listed(host.state)).toMatchObject([{ kind: "damaged" }]);
});

test("a dispatcher that runs is named, and the files it changes are not read", async () => {
  using host = machine();
  host.slots.open().write(held("launched"));
  using _running = holdAlone(host.lock());
  expect(await listed(host.state)).toEqual([
    {
      dispatcher: host.at("hub"),
      kind: "running",
      detail: expect.stringMatching(
        /^this dispatcher is running: (?:stop it with `|`lsof )/,
      ),
    },
  ]);
});

test("every dispatcher of every state folder is held off until the one who asked lets go", async () => {
  using first = machine();
  using second = machine();
  const locks = [first.lock("a"), first.lock("b"), second.lock("c")];
  for (const lock of locks) holdAlone(lock)[Symbol.dispose]();
  const child = ask("--state", first.state, "--state", second.state);
  expect((await firstLine(child)).waiting).toEqual([]);
  for (const lock of locks) expect(() => holdAlone(lock)).toThrow(StillRunning);
  child.stdin.end();
  await expectSpawnExited(child, 0);
  for (const lock of locks) holdAlone(lock)[Symbol.dispose]();
});

test.each([
  ["no folder", []],
  ["a relative folder", ["--state", "state"]],
  ["a folder that is not there", ["--state", "/nowhere/state"]],
])("%s is no answer", async (_, args) => {
  const child = ask(...args);
  await expectSpawnExited(child, 1);
  expect(await new Response(child.stdout).text()).toBe("");
});

test.skipIf(skipsOnWindows("file-system", "a POSIX file mode"))(
  "the lock it makes is closed to others",
  async () => {
    using host = machine();
    host.journal()[Symbol.dispose]();
    expect(await listed(host.state)).toEqual([]);
    expect(statSync(host.lock()).mode & 0o777).toBe(0o600);
  },
);

test("asking a machine that never ran a dispatcher makes no file", async () => {
  using host = machine();
  expect(await listed(host.state)).toEqual([]);
  expect(readdirSync(host.state)).toEqual([]);
});
