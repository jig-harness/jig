// Scope: when a Jira site counts as readable, over random orders of requests,
// answers and token changes. After each step the Hub is compared with a model
// that is written from the rule, not from the code: it keeps the whole history
// and asks it anew each time.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOOD,
  openJiraReader,
  pathOf,
  PROFILE,
  SEARCH,
} from "./hub-jira-access-fixture.ts";

const SEQUENCES = 3_000;
const STEPS = 28;
const SITE_READS = [PROFILE, SEARCH];
const cwd = mkdtempSync(join(tmpdir(), "jig-jira-model-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

/** Numbers from 0 to 1, the same ones for the same seed (mulberry32). */
function draws(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A body that breaks off after the status and the headers came. */
const cutOff = (status: number) =>
  new Response(
    new ReadableStream({
      pull: (controller) => controller.error(new Error("cut off")),
    }),
    { status },
  );
const refuse = (status: number, headers = {}) =>
  Response.json({}, { status, headers });

/** What Jira can answer beside the good answer. `ids` has issues with nothing
 * but an ID: enough for the inventory, too little for the other searches. */
const ANSWERS = {
  "401": () => refuse(401),
  "403": () => refuse(403),
  "404": () => refuse(404),
  "400": () => refuse(400),
  "302": () => refuse(302),
  "429": () => refuse(429, { "retry-after": "5" }),
  "500": () => refuse(500),
  "403 for a quota": () => refuse(403, { "retry-after": "5" }),
  "401 cut off": () => cutOff(401),
  "403 cut off": () => cutOff(403),
  "200 cut off": () => cutOff(200),
  empty: () => Response.json({}),
  ids: () => Response.json({ issues: [{ id: "20001" }], isLast: true }),
  "bad issue": () => Response.json({ issues: [{}], isLast: true }),
  "no answer": () => new Error("no answer"),
} as const;
const OTHER = Object.keys(ANSWERS) as (keyof typeof ANSWERS)[];
/** What the Hub asks once more by itself. */
const REPEATED: readonly string[] = [
  "500",
  "no answer",
  "401 cut off",
  "403 cut off",
  "200 cut off",
];

interface Asked {
  readonly path: string;
  readonly isInventory: boolean;
  /** The recovery check does not look into its answer. */
  readonly isProbe: boolean;
  /** When the read began. A repeat goes on with the read it repeats. */
  readonly begunAt: number;
  readonly settle: (answer: Response | Error) => void;
}

type Happened =
  | { readonly kind: "refusal" | "token"; readonly at: number }
  | {
      readonly kind: "usable";
      readonly path: string;
      readonly begunAt: number;
    };

/** The rule: a usable answer to both site reads, each begun after the last
 * refusal and after the file last changed, while the file holds a token. */
function mayRead(history: readonly Happened[], token: string | undefined) {
  const last = Math.max(
    ...history.map((one) => (one.kind === "usable" ? 0 : one.at)),
  );
  return (
    token !== undefined &&
    SITE_READS.every((path) =>
      history.some(
        (one) =>
          one.kind === "usable" && one.path === path && one.begunAt > last,
      ),
    )
  );
}

async function follow(seed: number) {
  const draw = draws(seed);
  const pick = <T>(from: readonly T[]) =>
    from[Math.floor(draw() * from.length)] as T;
  let token: string | undefined = "A";
  let now = 1;
  let isWell = false;
  let isProbing = false;
  let repeating: Asked | undefined;
  const asked: Asked[] = [];
  const running: Promise<unknown>[] = [];
  const steps: string[] = [];
  const history: Happened[] = [{ kind: "token", at: now }];

  const site = openJiraReader(
    cwd,
    async (url, { signal }) => {
      const path = pathOf(url);
      if (isWell) return Response.json(GOOD[path]?.());
      const answer = Promise.withResolvers<Response>();
      now += 1;
      const one: Asked = {
        path,
        isInventory: new URL(url).searchParams.get("fields") === "id",
        isProbe: isProbing,
        begunAt: repeating?.path === path ? repeating.begunAt : now,
        settle: (got) =>
          got instanceof Error ? answer.reject(got) : answer.resolve(got),
      };
      asked.push(one);
      signal?.addEventListener("abort", () => {
        const at = asked.indexOf(one);
        if (at >= 0) asked.splice(at, 1);
        answer.reject(new Error("aborted"));
      });
      return await answer.promise;
    },
    () => token,
  );
  const settled = async () => {
    for (let turn = 0; turn < 3; turn += 1) await Bun.sleep(0);
  };

  const reads = ["changes", "sweep", "inventory", "issue"] as const;
  const stops: AbortController[] = [];
  function begin(name: (typeof reads)[number] | "probe") {
    isProbing = name === "probe";
    const stop = new AbortController();
    stops.push(stop);
    const read = name === "probe" ? site.probe() : site[name](stop.signal);
    running.push(Promise.resolve(read).catch(() => undefined));
    steps.push(name);
  }

  function answer() {
    const [one] = asked.splice(Math.floor(draw() * asked.length), 1);
    if (!one) return;
    const { path, isInventory, isProbe, begunAt } = one;
    const kind = draw() < 0.55 ? "good" : pick(OTHER);
    steps.push(`${kind} to ${path} of ${begunAt}`);
    now += 1;
    const isSiteRead = SITE_READS.includes(path);
    if (
      kind.startsWith("401") ||
      (isSiteRead && /^40[34]/.test(kind) && kind !== "403 for a quota")
    )
      history.push({ kind: "refusal", at: now });
    const isUsable = kind === "good" || (kind === "ids" && isInventory);
    if (isSiteRead && isUsable && !isProbe)
      history.push({ kind: "usable", path, begunAt });
    if (REPEATED.includes(kind)) repeating = one;
    one.settle(
      kind === "good" ? Response.json(GOOD[path]?.()) : ANSWERS[kind](),
    );
  }

  function changeFile() {
    const next = pick(["A", "A", "B", undefined]);
    steps.push(`the file holds ${next}`);
    if (next === token) return;
    token = next;
    now += 1;
    history.push({ kind: "token", at: now });
  }

  let readable = 0;
  for (let step = 0; step < STEPS; step += 1) {
    const chance = draw();
    if (step === 0) begin("changes");
    else if (asked.length > 0 && chance < 0.55) answer();
    else if (chance < 0.78)
      begin(pick(["changes", "changes", ...reads, "probe"] as const));
    else if (chance < 0.86) changeFile();
    else if (chance < 0.92) {
      steps.push("a read is stopped");
      pick(stops).abort();
    } else {
      steps.push("time passes");
      await site.clock.advance(60_000);
    }
    await settled();
    repeating = undefined;
    isProbing = false;
    const is = site.isReadable();
    if (is !== mayRead(history, token)) return { steps, readable, wrong: is };
    if (is) readable += 1;
  }

  // Jira is well again: the next search for changes makes it readable.
  token ??= "A";
  isWell = true;
  for (const one of asked.splice(0))
    one.settle(Response.json(GOOD[one.path]?.()));
  await Promise.all(running);
  // Until the recovery check has passed, the circuit breaker sends nothing.
  await site.clock.advance(3_600_000);
  await site.recover();
  await site.changes();
  return { steps, readable, isBack: site.isReadable() };
}

test("a site is readable exactly when the rule says so, and the next search brings it back", async () => {
  let readable = 0;
  const faults: object[] = [];
  for (let seed = 1; seed <= SEQUENCES; seed += 1) {
    const { steps, readable: count, wrong, isBack } = await follow(seed);
    readable += count;
    if (wrong !== undefined) faults.push({ seed, wrong, steps });
    else if (!isBack) faults.push({ seed, isBack, steps });
  }
  // Shortest first: it says most.
  faults.sort((a, b) => JSON.stringify(a).length - JSON.stringify(b).length);
  expect({ count: faults.length, first: faults[0] }).toEqual({
    count: 0,
    first: undefined,
  });
  // The walk also has to go through sites that are readable.
  expect(readable).toBeGreaterThan(SEQUENCES);
}, 60_000);
