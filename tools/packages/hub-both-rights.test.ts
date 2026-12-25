// Scope: that retry, hold, release and stop ask for both rights in the
// repository, to read its work and to act on it, in every way to a whole Hub.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  enrollmentScratch,
  ORIGIN,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { storeOrders } from "./hub-oidc-fixture.ts";
import { tool } from "./hub-viewer-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  holdNamed,
  issue,
  principalOfAlice,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { ISSUE, openWork } from "./hub-work-fixture.ts";
import { kept } from "./hub-viewer-questions.ts";

const ACT = ["work.operate"] as const;
const BOTH = ["work.read", "work.operate"] as const;
const ABSENT = "issue:github.com:1001:999";
const VERBS = ["retry", "hold", "release", "stop"] as const;
type Verb = (typeof VERBS)[number];
type Ways = Readonly<
  Record<string, { at: "feed" | "auth"; headers: Record<string, string> }>
>;

let issued = 0;
/** Alice in every way, each holding `capabilities` within her grant. */
async function waysOf(
  hub: TestHub,
  capabilities: readonly string[],
): Promise<Ways> {
  const inBrowser = await browser(hub);
  const token = async (tokenClass: string) => {
    issued += 1;
    const message = issue(`token-${issued}`, { tokenClass, capabilities });
    const { status, payload } = await tokens(hub, inBrowser, "issue", message);
    assert.equal(status, 200, JSON.stringify(payload));
    return bearer(payload.token);
  };
  const session = await hub.viewers.openSession(principalOfAlice);
  const cookie = { Cookie: `__Host-jig_session=${session.token}` };
  const me = await ask(hub, "auth", "/auth/me", cookie);
  return {
    front: { at: "feed", headers: inBrowser },
    session: {
      at: "auth",
      headers: {
        ...cookie,
        Origin: ORIGIN,
        "X-Jig-Csrf": me.payload.csrfToken,
      },
    },
    cli: { at: "feed", headers: await token("human-cli") },
    mcp: { at: "feed", headers: await token("human-mcp") },
  };
}

/** Send one request and return the whole answer without its random ids. */
async function press(
  hub: TestHub,
  ways: Ways,
  way: string,
  verb: Verb,
  payload: object,
) {
  const { at, headers } = ways[way] ?? assert.fail(way);
  const message = frame(`work.${verb}`, payload);
  const mcp = way === "mcp";
  const response = await fetch(
    `${hub.listeners[at]?.origin}${mcp ? "/mcp" : `/feed/requests/${verb}`}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(mcp ? tool(`hub_work_${verb}`, message) : message),
    },
  );
  const body = (await response.text()).replaceAll("\\", "");
  return {
    status: response.status,
    body: body.replace(/"(id|traceId)":"[^"]*"/g, '"$1":"-"'),
    code: /"code":"([^"]+)"/.exec(body)?.[1],
    requestId: /"requestId":"([^"]+)"/.exec(body)?.[1],
  };
}

/** A request on this work that a person with both rights could make. */
const asking = (verb: Verb, workId: string, key: string, holdId?: string) => ({
  workId,
  idempotencyKey: key,
  ...(verb === "stop"
    ? { scope: "drive", reason: "Not now" }
    : { expectedEvidenceRevision: 1 }),
  ...(verb === "hold" ? { reason: "Wait" } : {}),
  ...(verb === "retry" ? { attempt: 1 } : {}),
  ...(verb === "release" && holdId ? { holdId } : {}),
});

async function openHeld() {
  const scratch = enrollmentScratch();
  const hub = await openWork(scratch);
  storeOrders(hub);
  await hub.admin.allowViewer(terms);
  const ways = await waysOf(hub, BOTH);
  const hold = asking("hold", ISSUE, "first");
  const placed = await press(hub, ways, "front", "hold", hold);
  assert(placed.requestId, placed.body);
  return { scratch, hub, ways, holdId: holdNamed(placed.requestId) };
}

for (const verb of VERBS)
  test(`${verb} is refused to who may act and not read, as for work that does not exist`, async () => {
    const { scratch, hub, ways: full, holdId } = await openHeld();
    // Tokens cut down to acting, while the person still has both rights.
    const cut = await waysOf(hub, ACT);
    const told: string[] = [];
    const expected: string[] = [];
    const tell = async (who: string, ways: Ways, way: string) => {
      const before = kept(hub);
      const key = `${who}-${way}`;
      const real = await press(
        hub,
        ways,
        way,
        verb,
        asking(verb, ISSUE, key, holdId),
      );
      const absent = await press(
        hub,
        ways,
        way,
        verb,
        asking(verb, ABSENT, `${key}-absent`, holdId),
      );
      const same = real.status === absent.status && real.body === absent.body;
      const stored = !Bun.deepEquals(kept(hub), before);
      told.push(`${key} ${real.status} ${real.code} ${same} ${stored}`);
      expected.push(`${key} 403 outside-scope true false`);
    };
    for (const way of ["cli", "mcp"]) await tell("cut-token", cut, way);
    await hub.admin.allowViewer({ ...terms, capabilities: ACT });
    // The browser's proof is for the grant of its hello.
    const narrow = await waysOf(hub, ACT);
    for (const way of Object.keys(narrow)) await tell("person", narrow, way);
    // Tokens issued for both rights lose what the grant no longer has.
    for (const way of ["cli", "mcp"]) await tell("old-token", full, way);
    expect(told).toEqual(expected);
    await hub[Symbol.asyncDispose]();
    scratch[Symbol.dispose]();
  });

test("who has both rights is answered as before in every way", async () => {
  const { scratch, hub, ways } = await openHeld();
  const told: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  for (const way of Object.keys(ways)) {
    const say = async (verb: Verb, holdId?: string) => {
      const payload = asking(verb, ISSUE, `both-${way}`, holdId);
      const answer = await press(hub, ways, way, verb, payload);
      told[`${way} ${verb}`] = answer.code ?? answer.status;
      return answer;
    };
    const { requestId } = await say("hold");
    // Held work is not tried again, which only a reader of the work is told.
    await say("retry");
    await say("stop");
    await say("release", holdNamed(requestId ?? ""));
    Object.assign(expected, {
      [`${way} hold`]: 200,
      [`${way} retry`]: "work-stopped",
      [`${way} stop`]: 200,
      [`${way} release`]: 200,
    });
  }
  expect(told).toEqual(expected);
  await hub[Symbol.asyncDispose]();
  scratch[Symbol.dispose]();
});

test("a request recorded with both rights stays, and its repeat is answered while both last", async () => {
  const { scratch, hub } = await openHeld();
  const hold = asking("hold", ISSUE, "first");
  const again = async () =>
    press(
      hub,
      { front: { at: "feed", headers: await browser(hub) } },
      "front",
      "hold",
      hold,
    );
  const requests = () => {
    const { control_request, replay } = kept(hub);
    return { control_request, replay };
  };
  const recorded = requests();
  expect(await again()).toMatchObject({ status: 200 });
  await hub.admin.allowViewer({ ...terms, capabilities: ACT });
  expect(await again()).toMatchObject({ status: 403, code: "outside-scope" });
  await hub.admin.allowViewer(terms);
  expect(await again()).toMatchObject({ status: 200 });
  expect(requests()).toEqual(recorded);
  await hub[Symbol.asyncDispose]();
  scratch[Symbol.dispose]();
});
