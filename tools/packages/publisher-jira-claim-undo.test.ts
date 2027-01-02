// Scope: taking back a Jira claim that has no agent: each part only while the
// issue shows it as the claim's own, each write sent once whatever its answer,
// and what stays named with its reason. Also what a claim does in a project
// that was stopped meanwhile. The clock is the test's own; nothing here waits.
import { afterAll, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EffectLedger } from "../../packages/dispatcher/src/effects/ledger.ts";
import type { JiraClaimLeft } from "../../packages/dispatcher/src/host/jira-claim-undo.ts";
import { keepLease } from "../../packages/dispatcher/src/host/lease.ts";
import { markerText } from "../../packages/dispatcher/src/publisher/jira-claim-look.ts";
import * as F from "./hub-jira-fixture.ts";
import { status } from "./hub-jira-rules.ts";
import {
  type Claimer,
  dice,
  fetchWithoutConnections,
  foreignComment,
  HUB_ID,
  ISSUE,
  leaseOf,
  nameOf,
  openClaimer,
  openSite,
  PERSON,
  RULE,
  type Site,
  US,
  wholeHistory,
} from "./jira-claim-fixture.ts";

const direct = fetchWithoutConnections(fetch);
const requests = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(direct, { preconnect: fetch.preconnect }),
);
afterAll(() => requests.mockRestore());

const CLAIM = ["PUT assignee", "POST transitions", "POST comment"];
const DELETE = "DELETE 10001";
const UNDO = ["POST transitions", "PUT assignee", DELETE];
const PARTS = ["status", "assignee", "marker"] as const;
const LOOK = ["GET changelog", "GET comment", `GET ${ISSUE}`, "GET comment"];

const reasons: string[] = [];
/** What the page shows is for people: no code name of ours, one line. */
afterAll(() => {
  expect(reasons.length).toBeGreaterThan(30);
  for (const reason of reasons) {
    expect(reason).toMatch(
      /^(Jig could not take back its|Somebody changed the) [^\n]{30,}$/,
    );
    expect(reason).not.toMatch(/undefined|null|\[object|Error:/);
    expect(reason).not.toContain(F.JIRA_TOKEN);
  }
});
async function undo(
  on: Claimer,
  change?: Parameters<Claimer["undo"]>[0],
): Promise<readonly JiraClaimLeft[]> {
  const left = await on.undo(change);
  reasons.push(...left.map(({ reason }) => reason));
  return left;
}
const partsOf = (left: readonly JiraClaimLeft[]) =>
  left.map(({ part }) => part);
const fieldsOf = (site: Site) => {
  const fields = site.jira.issues.get(ISSUE)?.fields as {
    assignee: { accountId: string } | null;
    status: { id: string };
  };
  return [fields.assignee?.accountId ?? null, fields.status.id];
};
const FREE = [null, "1"];
const OURS = [US.accountId, "3"];

/** A claim that was proved, and whose agent never started. */
async function taken(options: Parameters<typeof openClaimer>[1] = {}) {
  await using open = new AsyncDisposableStack();
  const site = open.use(openSite());
  const on = open.use(openClaimer(site, options));
  expect((await on.claim()).kind).toBe("claimed");
  on.waits.length = 0;
  const before = site.asked().length;
  const all = open.move();
  return {
    ...{ site, on },
    /** Asked by the undo alone. */
    asked: () => site.asked().slice(before),
    writes: () => site.writes().slice(CLAIM.length),
    /** Does something at the nth request of the undo. */
    at: (nth: number, act: () => unknown) =>
      site.at((_, count) => (count === before + nth ? act() : undefined)),
    [Symbol.asyncDispose]: () => all.disposeAsync(),
  };
}
const no = (code: number) =>
  Response.json({ errorMessages: ["Not here."], errors: {} }, { status: code });
const limit = (seconds: number) =>
  new Response(null, {
    status: 429,
    headers: { "Retry-After": String(seconds) },
  });

test("status, assignee and marker go back, and the next claim takes the issue again", async () => {
  await using it = await taken();
  const { site, on } = it;
  expect(fieldsOf(site)).toEqual(OURS);
  const seen: unknown[] = [];
  site.at((request) => {
    if (request.method === "GET") return;
    const { sent = [], undo: undone } = on.saved.at(-1) ?? {};
    seen.push([sent.length, undone]);
  });
  expect(await undo(on)).toEqual([]);
  expect(it.asked()).toEqual([
    "GET myself",
    // The history comes first and the comments come last.
    ...["GET transitions", ...LOOK, "POST transitions", "GET changelog"],
    ...[...LOOK, "PUT assignee", "GET changelog"],
    ...[...LOOK, "GET comment", DELETE],
  ]);
  // Each one is on disk as sent before it goes.
  expect(seen).toEqual([
    [3, { status: "sent" }],
    [4, { status: "done", assignee: "sent" }],
    [4, { status: "done", assignee: "done", marker: "sent" }],
  ]);
  expect(on.saved.at(-1)?.undo).toEqual({
    ...{ status: "done", assignee: "done", marker: "done" },
  });
  expect(fieldsOf(site)).toEqual(FREE);
  // Nothing is left to do, also after a restart.
  const before = site.asked().length;
  expect(await undo(on)).toEqual([]);
  expect(site.asked()).toHaveLength(before);

  using next = openClaimer(site, { leaseId: leaseOf(2) });
  expect((await next.claim()).kind).toBe("claimed");
});

test("without an undo the next claim finds the issue assigned to the Hub's account", async () => {
  await using it = await taken();
  using next = openClaimer(it.site, { leaseId: leaseOf(2) });
  expect(await next.claim()).toMatchObject({
    ...{ kind: "ended", wrote: false },
    reason: "The Jira issue is already assigned to the Hub's own account",
  });
});

test("a claim that ended half way takes back only what it wrote", async () => {
  for (const [at, name] of CLAIM.entries()) {
    await using site = openSite();
    using on = openClaimer(site);
    site.at((request) => (nameOf(request) === name ? no(400) : undefined));
    expect(await on.claim()).toMatchObject({ kind: "ended", wrote: at > 0 });
    site.jira.state.override = undefined;
    const before = site.writes().length;
    expect(await undo(on)).toEqual([]);
    expect(site.writes().slice(before)).toEqual(
      [[], ["PUT assignee"], ["POST transitions", "PUT assignee"]][at] ?? [],
    );
    expect(fieldsOf(site)).toEqual(FREE);
  }
});

test("a status without a way back stays, and with it the marker that names it as ours", async () => {
  const back = (id: string, fields?: object) => ({
    ...{ id, name: `Back ${id}`, to: status("new"), hasScreen: !!fields },
    ...(fields ? { fields } : {}),
  });
  const required = {
    reason: {
      ...{ key: "reason", name: "Reason", required: true },
      ...{ hasDefaultValue: false, operations: ["set"] },
      schema: { type: "string" },
    },
  };
  for (const [offers, words] of [
    [[], "offers no transition back"],
    [[back("5", required)], "offers no transition back"],
    [[back("5"), back("6")], "offers several transitions back"],
    [[back("5"), back("6", required)], "offers several transitions back"],
    [[{ ...back("5"), to: status("done") }], "offers no transition back"],
  ] as const) {
    await using it = await taken();
    it.site.jira.state.transitions = { "3": offers } as never;
    const left = await undo(it.on);
    expect(partsOf(left)).toEqual(["status", "marker"]);
    expect(left[0]?.reason).toContain(words);
    expect(left[1]?.reason).toContain("Delete it once");
    expect(it.writes()).toEqual(["PUT assignee"]);
    expect(fieldsOf(it.site)).toEqual([null, "3"]);
  }
});

/** The requests of an undisturbed undo. */
const LENGTH = 20;
test.each([
  ["assignee", { assignee: PERSON }, 0, PERSON.accountId],
  ["status", { status: status("done") }, 1, status("done").id],
] as const)(
  "a person's change of the %s at any request of the undo stays, or a person hears that it was replaced",
  async (field, change, at, value) => {
    const met = { stays: 0, replaced: 0 };
    for (const author of [PERSON, RULE, null])
      for (let nth = 1; nth <= LENGTH; nth += 1) {
        await using it = await taken();
        const { site, on } = it;
        it.at(nth, () => void site.jira.change(ISSUE, change, author));
        const left = await undo(on);
        const isThere = fieldsOf(site)[at] === value;
        const lost = left.find(({ reason }) => reason.includes("replaced"));
        expect({ nth, isKnown: isThere || lost?.part === field }).toEqual({
          ...{ nth, isKnown: true },
        });
        met[isThere ? "stays" : "replaced"] += 1;
        // Nothing is written twice, whatever happened.
        expect(new Set(it.writes()).size).toBe(it.writes().length);
      }
    // Only a change after the last read of the issue can be replaced: at the
    // comments, which come after it, or at the very write. Jira itself refuses
    // the move of an issue that has left its status.
    expect(met.replaced).toBe(field === "assignee" ? 6 : 0);
    expect(met.stays).toBeGreaterThan(50);
  },
);

test("the replaced value is named", async () => {
  await using it = await taken();
  it.site.at((request) => {
    if (nameOf(request) === "PUT assignee")
      it.site.jira.change(ISSUE, { assignee: PERSON }, PERSON);
  });
  const left = await undo(it.on);
  expect(partsOf(left)).toEqual(["assignee"]);
  expect(left[0]?.reason).toContain(
    `Somebody changed the assignee to "${PERSON.accountId}" just before`,
  );
  // It is over: nobody writes a third time. Whoever asks is told once more,
  // because the process may have ended before it could say so.
  const count = it.writes().length;
  expect(await undo(it.on)).toEqual(left);
  expect(it.writes()).toHaveLength(count);
});

test.each(UNDO.map((name, at) => [name, at] as const))(
  "a lost answer to %s is settled from what Jira shows, and it is never sent again",
  async (name, at) => {
    for (const hasArrived of [true, false]) {
      await using it = await taken();
      const { site, on } = it;
      const lose = (request: { method: string; rawPath: string }) =>
        nameOf(request as never) === name ? ("kill" as const) : undefined;
      if (hasArrived) site.jira.state.afterWrite = lose;
      else site.jira.state.beforeWrite = lose;
      const part = PARTS[at] ?? "marker";
      const waiting = part === "marker" ? [part] : [part, "marker" as const];
      const left = await undo(on);
      expect(partsOf(left)).toEqual(hasArrived ? [] : waiting);
      // The marker keeps others off the issue while a write may still land.
      const inTime = hasArrived || part === "marker" ? UNDO : UNDO.slice(0, 2);
      expect(it.writes()).toEqual([...inTime]);
      expect(on.record.undo?.[part]).toBe(hasArrived ? "done" : "sent");
      if (hasArrived) continue;
      expect(left[0]?.reason).toContain("does not send it again");
      // Two minutes, and then a person.
      expect(on.waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(
        119_000,
      );
      site.jira.state.beforeWrite = undefined;
      expect(partsOf(await undo(on))).toEqual(waiting);
      expect(it.writes()).toEqual([...inTime]);
      // It arrives late after all.
      const { jira } = site;
      if (part === "status") jira.change(ISSUE, { status: status("new") }, US);
      if (part === "assignee") jira.change(ISSUE, { assignee: null }, US);
      if (part === "marker") continue;
      expect(await undo(on)).toEqual([]);
      expect(it.writes()).toEqual(UNDO);
      expect(on.record.undo?.[part]).toBe("done");
    }
  },
);

test("Jira's no to an undo leaves that part, in Jira's words, and the marker with it", async () => {
  for (const [at, name] of UNDO.entries())
    for (const code of [400, 403, 404, 409]) {
      await using it = await taken();
      it.site.at((request) =>
        nameOf(request) === name ? no(code) : undefined,
      );
      const left = await undo(it.on);
      const part = PARTS[at] ?? "marker";
      expect(partsOf(left)).toEqual([...new Set([part, "marker" as const])]);
      expect(left[0]?.reason).toContain(`Jira answered ${code}: Not here.`);
      expect(it.writes()).toEqual(at === 2 ? UNDO : UNDO.slice(0, 2));
      // It was never applied, so it counts neither as sent nor as done.
      expect(it.on.record.undo).not.toHaveProperty(PARTS[at] ?? "marker");
      expect(it.on.record.sent).toHaveLength(at === 2 ? 4 : 3);
    }
});

test("a limit at any request only delays the undo, and one without end leaves the rest", async () => {
  await using plain = await taken();
  expect(await undo(plain.on)).toEqual([]);
  expect(plain.asked()).toHaveLength(LENGTH);
  for (let nth = 1; nth <= LENGTH; nth += 1) {
    await using it = await taken();
    it.at(nth, () => limit(45));
    expect({ nth, left: await undo(it.on) }).toEqual({ nth, left: [] });
    expect(it.on.waits).toEqual([45_000]);
    expect(fieldsOf(it.site)).toEqual(FREE);
  }
  await using it = await taken();
  it.site.at(() => limit(1));
  const left = await undo(it.on);
  expect(partsOf(left)).toEqual([...PARTS]);
  expect(left[0]?.reason).toContain("limit lasts longer than Jig waits");
  expect(it.on.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(
    120_000,
  );
  expect(it.writes()).toEqual([]);
});

test("history that comes late delays the undo; two minutes late, a person looks", async () => {
  for (const [lagMs, isDone] of [
    [40_000, true],
    [200_000, false],
  ] as const) {
    await using it = await taken();
    it.site.jira.state.historyLagMs = lagMs;
    const left = await undo(it.on);
    expect(partsOf(left)).toEqual(isDone ? [] : [...PARTS]);
    expect(new Set(it.writes()).size).toBe(it.writes().length);
  }
});

test("beside another server nothing is taken back, and the Hub hears of it", async () => {
  await using marked = await taken();
  foreignComment(marked.site, PERSON, markerText("hub-2", "lease-7"));
  const left = await undo(marked.on);
  expect(partsOf(left)).toEqual([...PARTS]);
  expect(left[2]?.reason).toContain("another server serves this project");
  expect(marked.writes()).toEqual([]);
  expect(marked.on.told).toMatchObject([
    { reason: "foreign-marker", id: "9001" },
  ]);
  expect(marked.on.saved.at(-1)).not.toHaveProperty("untold");

  // Also when only a change by our own account shows it, or the Hub is deaf.
  await using changed = await taken();
  changed.site.jira.change(ISSUE, { assignee: PERSON }, US);
  changed.on.says.hears = () => false;
  expect(partsOf(await undo(changed.on))).toEqual([...PARTS]);
  expect(changed.writes()).toEqual([]);
  expect(changed.on.saved.at(-1)?.untold).toMatchObject([
    {
      reason: "unexplained-change",
    },
  ]);
});

test("a marker that appears between the look and the write is looked at", async () => {
  await using it = await taken();
  let reads = 0;
  let isThere = false;
  it.site.at((request) => {
    if (nameOf(request) !== "GET comment") return;
    reads += 1;
    // The second read of the comments is the last request before the write.
    if (reads !== 2) return;
    isThere = true;
    foreignComment(it.site, PERSON, markerText("hub-2", "lease-7"));
  });
  expect(partsOf(await undo(it.on))).toEqual([...PARTS]);
  expect(isThere).toBe(true);
  expect(it.writes()).toEqual([]);
});

test("an issue that cannot be read whole is left as it is", async () => {
  const entry = {
    ...{ id: "7", created: F.jiraTime(1), updated: F.jiraTime(1) },
    ...{ author: PERSON, items: [], body: { type: "doc", content: [] } },
  };
  const list = { startAt: 0, total: 2, isLast: true };
  for (const [name, answer] of [
    ["GET changelog", { ...list, values: [entry, entry] }],
    ["GET comment", { ...list, comments: [entry, entry] }],
  ] as const) {
    await using it = await taken();
    it.site.at((request) =>
      nameOf(request) === name ? Response.json(answer) : undefined,
    );
    expect(partsOf(await undo(it.on))).toEqual([...PARTS]);
    expect(it.writes()).toEqual([]);
  }
  await using silent = await taken();
  silent.on.says.facts = undefined;
  expect(partsOf(await undo(silent.on))).toEqual([...PARTS]);
  expect(silent.writes()).toEqual([]);
});

/** Shows the claim's comment with other words or another author. */
function rewritten(site: Site, change: object) {
  site.at((request) => {
    if (nameOf(request) !== "GET comment") return undefined;
    const lines = markerText(HUB_ID, leaseOf(1)).split("\n");
    const comment = {
      ...{ id: "10001", author: US },
      ...{ created: F.jiraTime(1), updated: F.jiraTime(1) },
      body: {
        type: "doc",
        content: [...lines, ...("more" in change ? ["Mine!"] : [])].map(
          (text) => ({ type: "paragraph", content: [{ type: "text", text }] }),
        ),
      },
      ...change,
    };
    return Response.json({ startAt: 0, total: 1, comments: [comment] });
  });
}

test("a comment that somebody wrote into, or that is not ours, is not deleted", async () => {
  for (const change of [{ more: true }, { author: PERSON }]) {
    await using it = await taken();
    rewritten(it.site, change);
    const left = await undo(it.on);
    expect(partsOf(left)).toEqual(["marker"]);
    expect(left[0]?.reason).toContain("Somebody changed Jig's comment");
    expect(it.writes()).toEqual(UNDO.slice(0, 2));
  }
});

test("a marker whose ID is not known is found by its text, and one that is gone is done", async () => {
  await using it = await taken();
  it.on.record.marker = {};
  expect(await undo(it.on)).toEqual([]);
  expect(it.writes()).toEqual(UNDO);

  await using gone = await taken();
  gone.site.at((request) =>
    nameOf(request) === "GET comment"
      ? Response.json({ startAt: 0, total: 0, comments: [] })
      : undefined,
  );
  expect(await undo(gone.on)).toEqual([]);
  expect(gone.writes()).toEqual(UNDO.slice(0, 2));
  // Without its ID, "not there" may be "not there yet".
  await using late = await taken();
  late.on.record.marker = {};
  late.site.at((request) =>
    nameOf(request) === "GET comment"
      ? Response.json({ startAt: 0, total: 0, comments: [] })
      : undefined,
  );
  expect(partsOf(await undo(late.on))).toEqual(["marker"]);
});

test("consent that ended, or another account, takes nothing back", async () => {
  await using ended = await taken();
  ended.site.jira.state.token = "renewed";
  const left = await undo(ended.on);
  expect(partsOf(left)).toEqual([...PARTS]);
  expect(left[0]?.reason).toContain("Jira answered 401");
  expect(ended.writes()).toEqual([]);

  await using other = await taken();
  other.site.at((request) =>
    nameOf(request) === "GET myself"
      ? Response.json({ ...US, accountId: "somebody" })
      : undefined,
  );
  const [first] = await undo(other.on);
  expect(first?.reason).toContain("belongs to another account");
  expect(other.asked()).toEqual(["GET myself"]);

  // Consent that ends under way: what was sent is kept as sent.
  await using later = await taken();
  later.site.jira.state.afterWrite = () => {
    later.site.jira.state.token = "renewed";
    return undefined;
  };
  expect(partsOf(await undo(later.on))).toEqual([...PARTS]);
  expect(later.writes()).toEqual(UNDO.slice(0, 1));
  expect(later.on.record.undo).toEqual({ status: "sent" });
});

test("no undo begins after an agent may have started, without the lease, or after a stop", async () => {
  const past = (step: string) => (ledger: EffectLedger) => ({
    ...ledger,
    history: () =>
      [{ request: { effectKind: "launch" }, step }] as unknown as ReturnType<
        EffectLedger["history"]
      >,
  });
  for (const step of ["handed-over", "running", "uncertain", "applied"]) {
    await using it = await taken();
    const ledger = past(step)(it.on.ledger);
    const left = await undo(it.on, { ledger });
    expect(partsOf(left)).toEqual([...PARTS]);
    expect(it.asked()).toEqual([]);
  }
  await using refused = await taken();
  const ledger = past("not-started")(refused.on.ledger);
  expect(await undo(refused.on, { ledger })).toEqual([]);

  await using lapsed = await taken();
  expect(partsOf(await undo(lapsed.on, { live: () => false }))).toEqual([
    ...PARTS,
  ]);
  expect(lapsed.writes()).toEqual([]);

  await using short = await taken();
  short.site.advance(short.on.grant.endsAtMs - short.site.now() - 19_000);
  const [first] = await undo(short.on);
  expect(first?.reason).toContain("lease is too short");
  expect(short.writes()).toEqual([]);

  for (let nth = 1; nth <= LENGTH; nth += 1) {
    await using it = await taken();
    const stop = new AbortController();
    it.at(nth, () => stop.abort());
    await undo(it.on, { signal: stop.signal });
    const under = it.asked()[nth - 1]?.startsWith("GET") ? 0 : 1;
    const after = it.asked().slice(nth - 1);
    expect(after.filter((name) => !name.startsWith("GET"))).toHaveLength(under);
  }
});

test("a claim in a project that is stopped meanwhile makes no further write, and is taken back", async () => {
  for (const [at, name] of [undefined, ...CLAIM].entries()) {
    await using site = openSite();
    using on = openClaimer(site);
    const stop = () => {
      on.says.facts = { confirmedAtMs: 0, settled: [], stopped: true };
    };
    if (name === undefined) stop();
    site.at((request) => {
      if (nameOf(request) === name) stop();
    });
    const end = await on.claim();
    expect(end).toMatchObject({ kind: "ended", wrote: at > 0 });
    expect("reason" in end && end.reason).toContain("project was stopped");
    expect(site.writes()).toEqual(CLAIM.slice(0, at));
    expect(await undo(on)).toEqual([]);
    expect(fieldsOf(site)).toEqual(FREE);
  }
  // After the claim, the last look before the launch says it.
  await using it = await taken();
  const { on, site } = it;
  using late = openClaimer(site, { leaseId: leaseOf(2) });
  await undo(on);
  const end = await late.claim();
  if (end.kind !== "claimed") throw new TypeError(end.reason);
  late.says.facts = { confirmedAtMs: 0, settled: [], stopped: true };
  expect(await end.lastLook()).toMatchObject({ kind: "ended", wrote: true });
});

test("a claim that Jira shows only later is taken back once it does", async () => {
  await using site = openSite();
  using on = openClaimer(site);
  site.jira.state.historyLagMs = 125_000;
  expect((await on.claim()).kind).toBe("needs-person");
  site.jira.state.historyLagMs = 0;
  on.waits.length = 0;
  expect(await undo(on)).toEqual([]);
  expect(on.waits.length).toBeGreaterThan(0);
  expect(site.writes()).toEqual(["PUT assignee", "PUT assignee"]);
  expect(fieldsOf(site)).toEqual(FREE);
});

test("a field that shows another value without a reason in the history stays", async () => {
  await using it = await taken();
  it.site.at((request) => {
    if (nameOf(request) !== "POST transitions") return;
    it.site.jira.change(ISSUE, { assignee: PERSON }, PERSON, {
      visibleAtMs: it.site.now() + 9e6,
    });
  });
  const left = await undo(it.on);
  expect(partsOf(left)).toEqual(["assignee"]);
  expect(left[0]?.reason).toContain(
    "does not show that the assignee is still Jig's",
  );
  expect(fieldsOf(it.site)[0]).toBe(PERSON.accountId);
});

test("only a new entry of our own on this very field shows an undo", async () => {
  const lose = ({ jira }: Site, act: () => void = () => undefined) => {
    jira.state.beforeWrite = (request) => {
      if (nameOf(request) !== "PUT assignee") return undefined;
      act();
      return "kill";
    };
  };
  const expectOpen = async (on: Claimer) => {
    expect(partsOf(await undo(on))).toEqual(["assignee", "marker"]);
    expect(on.record.undo?.assignee).toBe("sent");
  };
  // A person takes the assignee away at the same moment.
  await using person = await taken();
  const { jira } = person.site;
  lose(person.site, () => jira.change(ISSUE, { assignee: null }, PERSON));
  await expectOpen(person.on);

  // Our account had done it once before the claim.
  await using site = openSite();
  site.jira.change(ISSUE, { assignee: US }, US);
  site.jira.change(ISSUE, { assignee: null }, US);
  using on = openClaimer(site);
  expect((await on.claim()).kind).toBe("claimed");
  lose(site);
  await expectOpen(on);

  // The way back empties another field.
  await using other = await taken();
  other.site.at((request) => {
    if (nameOf(request) !== "POST transitions") return undefined;
    const change = { status: status("new"), priority: null };
    other.site.jira.change(ISSUE, change, US);
    return new Response(null, { status: 204 });
  });
  lose(other.site);
  await expectOpen(other.on);
});

test("comments that were not read to the end prove nothing right before a write", async () => {
  // The second read ends the look before the first write; the seventh looks
  // for the marker itself.
  for (const [nth, name] of [
    [2, UNDO[0]],
    [7, DELETE],
  ] as const) {
    await using it = await taken();
    let reads = 0;
    it.site.at(async (request) => {
      if (nameOf(request) !== "GET comment") return undefined;
      reads += 1;
      if (reads !== nth) return undefined;
      expect(it.writes()).not.toContain(name ?? "");
      const lines = markerText(HUB_ID, leaseOf(1)).split("\n");
      const made = it.site.jira.requests.find(
        (one) => nameOf(one) === "POST comment",
      );
      const time = F.jiraTime((made?.atMs ?? 0) + 10);
      const own = {
        ...{ id: "10001", author: US, created: time, updated: time },
        body: {
          type: "doc",
          content: lines.map((text) => ({
            type: "paragraph",
            content: [{ type: "text", text }],
          })),
        },
      };
      const comments = nth === 2 ? [own] : [];
      return Response.json({ startAt: 0, total: 3, comments });
    });
    expect(await undo(it.on)).toEqual([]);
    expect(it.on.waits).toEqual([1_000]);
    expect(it.writes()).toEqual(UNDO);
  }
});

test("a token that is about to end begins no undo", async () => {
  await using it = await taken();
  const ends = new Date(Date.now() + 5_000).toISOString();
  writeFileSync(join(it.on.folder, "jira-token"), `${F.JIRA_TOKEN}\n${ends}\n`);
  expect(partsOf(await undo(it.on))).toEqual([...PARTS]);
  expect(it.writes()).toEqual([]);
});

test("a limit and a stop are called by their names", async () => {
  await using short = openSite();
  using lapsing = openClaimer(short, { leaseMs: 300_000 });
  short.at(() => limit(300));
  expect(await lapsing.claim()).toMatchObject({
    kind: "deferred",
    reason: expect.stringMatching(/^The lease is too short to go on: Jira/),
  });

  await using limited = openSite();
  using on = openClaimer(limited);
  let isSent = false;
  limited.jira.state.afterWrite = () => {
    isSent = true;
    return new Response(null, { status: 503 });
  };
  limited.at(() => (isSent ? limit(1) : undefined));
  const end = await on.claim();
  if (end.kind !== "needs-person") throw new TypeError(end.kind);
  expect(end.reason).toContain("limit lasts longer than Jig waits");
  expect(end.reason).not.toContain("lease");

  await using stopped = openSite();
  using told = openClaimer(stopped);
  stopped.at((request) => {
    if (nameOf(request) === "GET transitions") told.stop.abort("host-shutdown");
  });
  expect(await told.claim()).toEqual({
    ...{ kind: "deferred", wrote: false },
    reason: "Jig was told to stop meanwhile",
  });
});

test("random orders: what an undo replaced is told, nothing is sent twice, and no rest is left unsaid", async () => {
  const met = { whole: 0, left: 0, replaced: 0 };
  for (let seed = 1; seed <= 400; seed += 1) {
    const roll = dice(seed);
    await using it = await taken();
    const { site, on } = it;
    const { state } = site.jira;
    state.historyLagMs = roll.of([0, 0, 1_500, 20_000]);
    const lose = () =>
      roll.chance(0.08) ? new Response(null, { status: 503 }) : undefined;
    state.beforeWrite = lose;
    state.afterWrite = lose;
    const free = new Set<unknown>();
    site.at((request) => {
      if (roll.chance(0.1))
        site.jira.change(
          ISSUE,
          roll.of([
            { assignee: PERSON },
            { assignee: null },
            { status: status("done") },
            { summary: `Name ${seed}` },
          ]),
          roll.of([PERSON, RULE, null]),
          { visibleAtMs: site.now() + roll.of([0, 0, 3_000, 9e6]) },
        );
      if (!roll.chance(0.03)) return undefined;
      free.add(request);
      return limit(2);
    });
    const left = await undo(on);
    // A second process finds the same record, and only looks at what was sent.
    const again = await undo(on);
    // A limit applied nothing, so only that allows a second one.
    const names = site.jira.requests
      .slice(-it.asked().length)
      .filter((request) => request.method !== "GET" && !free.has(request))
      .map(nameOf);
    expect({ seed, names }).toEqual({ seed, names: [...new Set(names)] });
    const own = (await wholeHistory(site)).filter(
      ({ author, items }) =>
        author?.accountId === US.accountId &&
        items.some(({ fieldId, to }) => fieldId === "assignee" && to === null),
    );
    expect(own.length).toBeLessThanOrEqual(1);
    const isLost = own.some(({ items }) =>
      items.some(
        ({ fieldId, from }) => fieldId === "assignee" && from !== US.accountId,
      ),
    );
    const told = [...left, ...again];
    // The marker is the last to go: with it, whatever else is still ours stays.
    const isOurs = again.some(
      ({ reason, isOthers }) =>
        !isOthers && /could not take back its (status|assignee)/.test(reason),
    );
    const isMarked = again.some(({ part }) => part === "marker");
    if (isOurs) expect({ seed, isMarked }).toEqual({ seed, isMarked: true });
    const isTold = told.some(
      ({ part, reason }) =>
        part === "assignee" && /replaced|did not show in time/.test(reason),
    );
    if (isLost) expect({ seed, isTold }).toEqual({ seed, isTold: true });
    if (left.length === 0) {
      const [assignee, now] = fieldsOf(site);
      expect({ seed, assignee, now }).not.toMatchObject({
        assignee: US.accountId,
      });
      expect(now).not.toBe(OURS[1]);
    }
    met[left.length === 0 ? "whole" : "left"] += 1;
    if (isLost) met.replaced += 1;
  }
  // Each was met often enough, so the loop proves something.
  expect(met.whole).toBeGreaterThan(60);
  expect(met.left).toBeGreaterThan(60);
  expect(met.replaced).toBeGreaterThan(5);
}, 60_000);

test("a value that an undo replaced is told also when the process ends right after it", async () => {
  await using it = await taken();
  const { site, on } = it;
  const { state } = site.jira;
  // A workflow that allows every way from every status.
  const ways = Object.values(state.transitions).flat();
  state.transitions = () => ways;
  const moved = { ...status("indeterminate"), id: "77", name: "In Review" };
  site.at((request) => {
    if (nameOf(request) !== "POST transitions" || it.writes().length > 1)
      return;
    site.jira.change(ISSUE, { status: moved }, PERSON);
  });
  const killed = new Error("killed");
  await expect(
    on.undo({
      save() {
        const now = structuredClone(on.record);
        on.saved.push(now);
        if (now.undo?.status === "done") throw killed;
      },
    }),
  ).rejects.toBe(killed);
  using next = openClaimer(site, { record: on.saved.at(-1) ?? {} });
  const left = await undo(next);
  expect(partsOf(left)).toEqual(["status"]);
  // A person knows a status by its name.
  expect(left[0]?.reason).toContain('changed the status to "In Review" just');
});

test("two undos of one claim at the same time send each write once", async () => {
  await using it = await taken();
  const both = await Promise.all([undo(it.on), undo(it.on)]);
  expect(both).toEqual([[], []]);
  expect(it.writes()).toEqual(UNDO);
  expect(fieldsOf(it.site)).toEqual(FREE);
});

test("what a person has put back already is not called a failure", async () => {
  await using it = await taken();
  const { jira } = it.site;
  jira.change(ISSUE, { assignee: null, status: status("new") }, PERSON);
  expect(await undo(it.on)).toEqual([]);
  expect(it.writes()).toEqual([DELETE]);
  expect(it.on.record.undo).toEqual({
    ...{ status: "done", assignee: "done", marker: "done" },
  });
});

test("an attempt without its lease asks Jira nothing, and tells the Hub what it had not taken", async () => {
  await using it = await taken();
  const evidence = { reason: "foreign-marker", id: "9001", atMs: 1 } as const;
  it.on.record.untold = [evidence];
  expect(partsOf(await undo(it.on, { live: () => false }))).toEqual([...PARTS]);
  expect(it.asked()).toEqual([]);
  expect(it.on.told).toEqual([evidence]);
  expect(it.on.record.untold).toBeUndefined();
  expect(await undo(it.on)).toEqual([]);
  expect(it.on.told).toEqual([evidence]);
});

test("a new piece of evidence stands beside those that the Hub has not taken in", async () => {
  await using it = await taken();
  const before = [
    { reason: "foreign-marker", id: "77001", atMs: 1 },
    // A history entry may have the number of a comment.
    { reason: "unexplained-change", id: "9001", atMs: 1 },
  ] as const;
  const all = [...before, { reason: "foreign-marker", id: "9001" }];
  it.on.record.untold = before;
  foreignComment(it.site, PERSON, markerText("hub-2", "lease-7"));
  it.on.says.hears = () => false;
  await undo(it.on);
  expect(it.on.record.untold).toMatchObject(all);
  it.on.says.hears = () => true;
  await undo(it.on);
  expect(it.on.told).toMatchObject(all);
  expect(it.on.record.untold).toBeUndefined();
});

test("a lease that ends between two parts, or an agent that starts there, stops the undo", async () => {
  await using lapsing = await taken();
  let isHeld = true;
  lapsing.site.at((request) => {
    if (nameOf(request) === "POST transitions" && lapsing.writes().length)
      isHeld = false;
  });
  expect(
    partsOf(await undo(lapsing.on, { holds: () => Promise.resolve(isHeld) })),
  ).toEqual(["assignee", "marker"]);
  expect(lapsing.writes()).toEqual(["POST transitions"]);

  await using starting = await taken();
  const { on } = starting;
  let isStarted = false;
  starting.at(6, () => {
    isStarted = true;
  });
  const launched = {
    request: { effectKind: "launch" },
    step: "running",
  } as ReturnType<EffectLedger["history"]>[number];
  const history: EffectLedger["history"] = (...of) => [
    ...on.ledger.history(...of),
    ...(isStarted ? [launched] : []),
  ];
  expect(partsOf(await undo(on, { ledger: { history } }))).toEqual([...PARTS]);
  expect(starting.writes()).toEqual([]);
});

test("a claim goes back when the Hub renews a lease that was almost over, however slowly", async () => {
  await using it = await taken();
  const { on, site } = it;
  const { grant } = on;
  await using lease = keepLease(
    {
      async renew() {
        const endsAtMs = site.now() + 300_000;
        site.advance(1900);
        return { leaseId: grant.leaseId, status: "renewed", endsAtMs };
      },
    },
    { now: site.now, sleep: async () => undefined },
    { ...grant, endsAtMs: site.now() + 21_000 },
    () => undefined,
  );
  lease.workerEnded();
  expect(await undo(on, { holds: lease.holds, live: lease.live })).toEqual([]);
  expect(it.writes()).toEqual(UNDO);
  expect(fieldsOf(site)).toEqual(FREE);
});

test("a release after the first part keeps the others, also when an older renewal is answered late", async () => {
  await using it = await taken();
  const { on, site } = it;
  const { grant } = on;
  const late = Promise.withResolvers<void>();
  let asked = 0;
  await using lease = keepLease(
    {
      async renew() {
        asked += 1;
        const endsAtMs = site.now() + 300_000;
        const answer = { leaseId: grant.leaseId, endsAtMs };
        // The first part is taken back with the first answer. Before the next
        // one the host renews by itself, and then the attempt is released.
        if (asked === 2) await late.promise;
        if (asked < 3) return { ...answer, status: "renewed" };
        setImmediate(late.resolve);
        return { ...answer, status: "attempt-closed" };
      },
    },
    { now: site.now, sleep: async () => undefined },
    { ...grant, endsAtMs: site.now() + 60_000 },
    () => undefined,
  );
  lease.workerEnded();
  site.at((request) => {
    if (nameOf(request) === "POST transitions" && it.writes().length)
      lease.renewNow();
  });
  const left = await undo(on, { holds: lease.holds, live: lease.live });
  expect(partsOf(left)).toEqual(["assignee", "marker"]);
  expect(it.writes()).toEqual(["POST transitions"]);
});
