import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  anchors,
  type ContractCase,
  FAULTS,
  type Fault,
  loadCases,
  loadProtocol,
  mappingIssues,
  parseCase,
} from "./hub-contract/cases.ts";
import { changes, judge, match } from "./hub-contract/judge.ts";
import { caseSubject } from "./hub-controllers/subject.ts";
import {
  CASES_DIR,
  runCase,
  verifyHubContractCases,
} from "./verify-hub-contract-cases.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const SCRIPT = join(ROOT, "tools/design/verify-hub-contract-cases.ts");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const loaded = loadCases(join(ROOT, CASES_DIR));
const protocol = loadProtocol(ROOT);
const subjects = caseSubject(ROOT);

function caseNamed(id: string): ContractCase {
  const found = loaded.cases.find((c) => c.id === id);
  if (!found) throw new Error(`no case ${id}`);
  return found;
}

/** A copy of the inputs the verifier reads, to change without touching the tree. */
function copyRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-contract-"));
  temps.push(dir);
  for (const path of [
    "design/hub-contract-cases",
    "design/hub-protocol",
    "design/hub-parity/workflows.json",
    "design/hub-verification.md",
  ]) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  }
  return dir;
}

describe("the independent contract cases", () => {
  test("load cleanly and map to the registry, the workflows and their sources", () => {
    expect(loaded.issues).toEqual([]);
    expect(protocol.issues).toEqual([]);
    expect(loaded.cases.length).toBeGreaterThan(0);
    for (const c of loaded.cases)
      expect({ id: c.id, issues: mappingIssues(c, protocol, ROOT) }).toEqual({
        id: c.id,
        issues: [],
      });
  });

  test("pass against the skeleton subject, and every deliberate fault fails the cases that name it", () => {
    const summary = verifyHubContractCases({ root: ROOT });
    expect(summary.failures).toEqual([]);
    expect(summary.firstFailureMs).toBeNull();
    for (const fault of FAULTS) {
      const named = loaded.cases.filter((c) => c.catches.includes(fault));
      expect(named.length).toBeGreaterThan(0);
      for (const c of named) expect(summary.faults[fault]).toContain(c.id);
    }
  });

  const fails: Record<Fault, [string, RegExp]> = {
    grant: ["claim-superseded-grant", /status: expected 403, got 200/u],
    "field-type": [
      "claim-granted",
      /payload\.attempt: expected integer 3, got string "3"/u,
    ],
    refusal: ["consume-replayed", /status: expected 409, got 200/u],
    transaction: ["claim-stale-revision", /forbidden recovery-log\.append/u],
    protocol: [
      "viewer-hello-requires-shared-version",
      /status: expected 426, got 200/u,
    ],
    cursor: [
      "viewer-intermediate-part-has-no-cursor",
      /payload\.cursor: expected null/u,
    ],
    exclusivity: [
      "effect-escalate-keeps-uncertain-lock",
      /exclusivityHeld: expected true, got false/u,
    ],
  };
  for (const fault of FAULTS) {
    test(`a changed ${fault} fails its matching case`, () => {
      const [id, why] = fails[fault];
      const c = caseNamed(id);
      expect(runCase(c, subjects([]), protocol)).toEqual([]);
      const issues = runCase(c, subjects([fault]), protocol);
      expect(issues.join("\n")).toMatch(why);
    });
  }

  test("a refused transaction that kept its writes is named in the state change", () => {
    const issues = runCase(
      caseNamed("consume-stale-revision"),
      subjects(["transaction"]),
      protocol,
    );
    expect(issues).toContainEqual(
      expect.stringContaining(
        "state reservations/2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001: unexpected change",
      ),
    );
  });

  test("a subject that ignores the faults leaves each fault's cases passing, and the verifier says so", () => {
    const summary = verifyHubContractCases({
      root: ROOT,
      subject: () => subjects([]),
    });
    for (const fault of FAULTS) expect(summary.faults[fault]).toEqual([]);
    expect(summary.failures).toContain(
      "fault grant: case claim-superseded-grant still passes",
    );
    expect(summary.firstFailureMs).not.toBeNull();
  });

  test("a case that misstates its workflow provenance is refused", () => {
    const c = caseNamed("claim-granted");
    expect(mappingIssues({ ...c, workflows: [] }, protocol, ROOT)).toEqual([
      "claim-granted: missing workflow skill:drive-pr that relies on OP-HOST-04",
    ]);
    expect(
      mappingIssues({ ...c, workflows: ["skill:do-item"] }, protocol, ROOT),
    ).toEqual([
      "claim-granted: workflow skill:do-item does not rely on OP-HOST-04",
      "claim-granted: missing workflow skill:drive-pr that relies on OP-HOST-04",
    ]);
  });

  test("refuses a reservation at its expiry", () => {
    const c = caseNamed("consume-expired-reservation");
    expect(runCase(c, subjects([]), protocol)).toEqual([]);
    expect(
      runCase({ ...c, clockMs: 1765900059999 }, subjects([]), protocol),
    ).toContain("status: expected 409, got 200");
  });

  /** The case with its expected refusal code replaced by `code`. */
  function expectingCode(c: ContractCase, code: string): ContractCase {
    const reply = c.expect.reply as Record<string, unknown>;
    const payload = reply.payload as Record<string, unknown>;
    return {
      ...c,
      expect: {
        ...c.expect,
        reply: { ...reply, payload: { ...payload, code } },
      },
    };
  }

  for (const id of ["consume-expired-reservation", "consume-past-expiry"]) {
    test(`${id} refuses as reservation-expired, not already-consumed`, () => {
      const c = caseNamed(id);
      expect(runCase(c, subjects([]), protocol)).toEqual([]);
      expect(
        runCase(expectingCode(c, "already-consumed"), subjects([]), protocol),
      ).toContain(
        'reply.payload.code: expected "already-consumed", got "reservation-expired"',
      );
    });
  }

  test("an expired reservation takes precedence over an expired lease", () => {
    const c = caseNamed("consume-expired-reservation");
    const given = structuredClone(c.given) as {
      leases: { w7: { expiresAtMs: number } };
    };
    given.leases.w7.expiresAtMs = c.clockMs;
    expect(runCase({ ...c, given }, subjects([]), protocol)).toEqual([]);
  });

  test("refuses every retired legacy route", () => {
    for (const route of ["/v1/claim", "/v1/check", "/v1/end"]) {
      const c = loaded.cases.find(
        (item) =>
          item.operation.opId === "OP-HOST-18" &&
          item.request.route === `POST ${route}`,
      );
      if (!c) throw new Error(`no retired case for ${route}`);
      expect({ route, issues: runCase(c, subjects([]), protocol) }).toEqual({
        route,
        issues: [],
      });
    }
  });

  test("a contract change to a field's type fails the case that sends it", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/schemas/host.schema.json");
    const schema = JSON.parse(readFileSync(path, "utf8"));
    schema.$defs.workClaimRequest.properties.payload.properties.grantRevision =
      {
        type: "string",
      };
    writeFileSync(path, JSON.stringify(schema));
    const summary = verifyHubContractCases({ root: dir });
    expect(summary.failures).toContainEqual(
      expect.stringMatching(
        /^claim-granted: request breaks host\.schema\.json#\/\$defs\/workClaimRequest/u,
      ),
    );
    expect(summary.failures).toContainEqual(
      expect.stringMatching(
        /^claim-coerced-revision: request meant to be invalid passes/u,
      ),
    );
  });

  test("a foreign host filter has the empty page watermark without the foreign row too", () => {
    const c = caseNamed("list-hides-foreign-host-count");
    expect(runCase(c, subjects([]), protocol)).toEqual([]);
    expect(
      runCase(
        { ...c, given: { ...c.given, work: {} } },
        subjects([]),
        protocol,
      ),
    ).toEqual([]);
  });

  test("a duty case must expect a delivery of its own kind", () => {
    const notice = caseNamed("notice-duty-excludes-stale-owner-generation");
    const labels = caseNamed("labels-duty-excludes-stale-owner-generation");
    expect(
      mappingIssues({ ...notice, expect: labels.expect }, protocol, ROOT),
    ).toEqual([
      "notice-duty-excludes-stale-owner-generation: missing expected deliveries for duty.notice: notice",
    ]);
  });

  test("a duty case's expected events and reply must pass the feed schemas", () => {
    const c = caseNamed("notice-duty-excludes-stale-owner-generation");
    const reply = structuredClone(c.expect.reply) as {
      payload: {
        grantRevision: unknown;
        events: { payload: { streamSeq: unknown } }[];
      };
    };
    const brokenEvent = structuredClone(reply);
    const first = brokenEvent.payload.events[0];
    if (!first) throw new Error("no expected event");
    first.payload.streamSeq = "21";
    const eventIssues = mappingIssues(
      { ...c, expect: { ...c.expect, reply: brokenEvent } },
      protocol,
      ROOT,
    );
    expect(eventIssues.join("\n")).toContain(
      "notice-duty-excludes-stale-owner-generation: expected event breaks host.schema.json#/$defs/dutyOfferedEvent",
    );
    const brokenReply = structuredClone(reply);
    brokenReply.payload.grantRevision = "11";
    expect(
      mappingIssues(
        { ...c, expect: { ...c.expect, reply: brokenReply } },
        protocol,
        ROOT,
      ),
    ).toEqual([
      expect.stringContaining(
        "notice-duty-excludes-stale-owner-generation: expected reply breaks host.schema.json#/$defs/hostBatchReply",
      ),
    ]);
  });

  function expectingBoardEvent(offerId: unknown, boardState: unknown) {
    const c = caseNamed("board-duty-excludes-stale-owner-generation");
    const reply = structuredClone(c.expect.reply) as {
      payload: {
        events: {
          payload: { offerId: unknown; target: { boardState: unknown } };
        }[];
      };
    };
    const event = reply.payload.events[0];
    if (!event) throw new Error("no expected board event");
    event.payload.offerId = offerId;
    event.payload.target.boardState = boardState;
    return { ...c, expect: { ...c.expect, reply } };
  }

  test("requires a matcher to establish the board state's minimum length", () => {
    const c = expectingBoardEvent("7".repeat(32), { $type: "string" });
    expect(mappingIssues(c, protocol, ROOT)).toContainEqual(
      expect.stringMatching(
        /cannot establish schema constraints.*target\.boardState/u,
      ),
    );
  });

  test("accepts an escaped digit class contained in the offer ID schema", () => {
    const c = expectingBoardEvent({ $pattern: "^[\\d]{32}$" }, "pr_open");
    expect(mappingIssues(c, protocol, ROOT)).toEqual([]);
  });

  test("reports an unsupported matcher without blaming an invented value", () => {
    const c = expectingBoardEvent({ $pattern: "^(?:[0-9]){32}$" }, "pr_open");
    const issues = mappingIssues(c, protocol, ROOT);
    expect(issues).toContainEqual(
      expect.stringMatching(/cannot verify matcher pattern.*offerId/u),
    );
    expect(issues.join("\n")).not.toContain("breaks");
  });

  test("a maintenance case with only a red-base delivery leaves the other duties uncovered", () => {
    const c = caseNamed("maintenance-delivers-all-duty-kinds");
    const reply = c.expect.reply as { payload: { events: unknown[] } };
    expect(
      mappingIssues(
        {
          ...c,
          expect: {
            ...c.expect,
            reply: {
              ...reply,
              payload: {
                ...reply.payload,
                events: reply.payload.events.slice(0, 1),
              },
            },
          },
        },
        protocol,
        ROOT,
      ),
    ).toEqual([
      "maintenance-delivers-all-duty-kinds: missing expected deliveries for duty.maintenance: followup-settle, release-tag, progress-review, conflict-rate-refresh",
    ]);
  });

  test("maintenance covers the duty kinds no other duty operation carries", () => {
    expect(protocol.maintenanceDuties).toEqual([
      "followup-settle",
      "red-base-check",
      "release-tag",
      "progress-review",
      "conflict-rate-refresh",
    ]);
  });

  test("a duty kind added to the delivery schema is owed by the maintenance case", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/schemas/host.schema.json");
    const schema = JSON.parse(readFileSync(path, "utf8"));
    const variants = schema.$defs.dutyOfferedEvent.properties.payload.oneOf;
    const added = structuredClone(variants.at(-1));
    added.properties.dutyKind = { const: "stale-branch-sweep" };
    variants.push(added);
    writeFileSync(path, JSON.stringify(schema));
    const changed = loadProtocol(dir);
    expect(changed.issues).toEqual([]);
    expect(
      mappingIssues(
        caseNamed("maintenance-delivers-all-duty-kinds"),
        changed,
        dir,
      ),
    ).toEqual([
      "maintenance-delivers-all-duty-kinds: missing expected deliveries for duty.maintenance: stale-branch-sweep",
    ]);
  });

  test("a delivery schema offering no maintenance duty is a protocol issue", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/schemas/host.schema.json");
    const schema = JSON.parse(readFileSync(path, "utf8"));
    const payload = schema.$defs.dutyOfferedEvent.properties.payload;
    payload.oneOf = payload.oneOf.slice(0, 6);
    writeFileSync(path, JSON.stringify(schema));
    expect(loadProtocol(dir).issues).toContain(
      "registry.json: duty.maintenance's request schema host.schema.json#/$defs/dutyOfferedEvent offers no maintenance duty kinds",
    );
  });

  test("a delivery variant whose duty kind cannot be read is a protocol issue", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/schemas/host.schema.json");
    const schema = JSON.parse(readFileSync(path, "utf8"));
    const variants = schema.$defs.dutyOfferedEvent.properties.payload.oneOf;
    const last = variants.length - 1;
    schema.$defs.dutyMoved = variants[last];
    variants[last] = { $ref: "#/$defs/dutyMoved" };
    writeFileSync(path, JSON.stringify(schema));
    expect(loadProtocol(dir).issues).toContain(
      `registry.json: duty.maintenance's request schema host.schema.json#/$defs/dutyOfferedEvent names no constant dutyKind in variant ${last}`,
    );
  });

  test("the escalation ID names an item in an authorized snapshot", () => {
    const c = caseNamed("effect-escalate-keeps-uncertain-lock");
    const snapshot = caseNamed("viewer-snapshot-scopes-work-and-inbox");
    const subject = subjects([]);
    const recorded = subject.invoke({
      route: "POST /v1/effect/escalate",
      audience: "host",
      clockMs: c.clockMs,
      state: c.given,
      caller: c.caller,
      body: c.request.body,
    });
    const read = subject.invoke({
      route: "POST /feed/snapshot",
      audience: "feed",
      clockMs: c.clockMs,
      state: {
        ...snapshot.given,
        ...recorded.state,
        viewerInbox: {
          ...snapshot.given.viewerInbox,
          ...recorded.state.viewerInbox,
        },
      },
      caller: snapshot.caller,
      body: snapshot.request.body,
    });
    const { inboxItemId } = (
      recorded.reply as { payload: { inboxItemId: string } }
    ).payload;
    expect(read).toMatchObject({
      status: 200,
      reply: {
        payload: {
          inbox: [
            {
              inboxId: inboxItemId,
              workId: "w7",
              category: "escalated-effect",
            },
          ],
        },
      },
    });
  });

  test("an explicit route must name a signature of the operation", () => {
    const c = caseNamed("claim-granted");
    expect(
      mappingIssues(
        { ...c, request: { ...c.request, route: "POST /v1/lease/release" } },
        protocol,
        ROOT,
      ),
    ).toEqual([
      "claim-granted: OP-HOST-04 has no matching signature at POST /v1/lease/release on host",
    ]);
  });

  test("the stored join poll digest must come from the returned token", () => {
    const bindings = new Map<string, unknown>([["poll", "example"]]);
    expect(
      match({ $sha256Of: "poll" }, "0".repeat(64), "digest", bindings),
    ).toEqual(["digest: expected the SHA-256 digest of poll"]);
  });

  test("a case mapped to the wrong version or audience is refused", () => {
    const c = caseNamed("claim-granted");
    const wrong = {
      ...c,
      operation: { ...c.operation, version: 2, audience: "feed" },
    };
    expect(mappingIssues(wrong, protocol, ROOT)).toEqual([
      "claim-granted: OP-HOST-04 version is 1 in the registry, 2 in the case",
      "claim-granted: OP-HOST-04 audience is host in the registry, feed in the case",
    ]);
    const unanchored = {
      ...c,
      source: "design/hub-verification.md#no-such-heading",
    };
    expect(mappingIssues(unanchored, protocol, ROOT)).toEqual([
      "claim-granted: source design/hub-verification.md has no heading #no-such-heading",
    ]);
  });

  test("a case with an unknown field or fault is refused", () => {
    const c = caseNamed("claim-granted");
    expect(parseCase({ ...c, extra: true }, "x")).toEqual([
      "x: unknown field extra",
    ]);
    expect(parseCase({ ...c, catches: ["timing"] }, "x")).toEqual([
      `x: catches must list faults from ${FAULTS.join(", ")}`,
    ]);
  });
});

describe("the judge", () => {
  test("refuses an extra field, a coerced type and an unmatched pattern", () => {
    expect(match({ a: 1 }, { a: 1, b: 2 }, "r")).toEqual([
      "r.b: unexpected field 2",
    ]);
    expect(match({ a: 1 }, { a: "1" }, "r")).toEqual([
      'r.a: expected integer 1, got string "1"',
    ]);
    expect(match({ $pattern: "^[0-9a-f]{4}$" }, "XYZW", "r")).toEqual([
      'r: "XYZW" does not match ^[0-9a-f]{4}$',
    ]);
    expect(match({ $type: "string" }, null, "r")).toEqual([
      "r: expected a string, got null",
    ]);
  });

  test("names unexpected and missing state changes and forbidden effects", () => {
    const before = { t: { a: { n: 1 } } };
    const after = { t: { a: { n: 2 }, b: { n: 1 } } };
    expect([...changes(before, after).keys()]).toEqual(["t/a", "t/b"]);
    const issues = judge(
      {
        status: 200,
        reply: {},
        state: { "t/a": { n: 2 }, "t/c": null },
        effects: [],
        forbidden: ["launch"],
      },
      before,
      { status: 200, reply: {}, state: after, effects: [{ kind: "launch" }] },
    );
    expect(issues).toEqual([
      'state t/b: unexpected change to {"n":1}',
      "state t/c: expected a change to null, found none",
      'effects: forbidden launch {"kind":"launch"}',
      "effects: expected 0 items, got 1",
    ]);
  });

  test("sees a null record added or removed", () => {
    expect([...changes({ t: {} }, { t: { a: null } }).keys()]).toEqual(["t/a"]);
    expect([...changes({ t: { a: null } }, { t: {} }).keys()]).toEqual(["t/a"]);
    expect([...changes({ t: { a: null } }, { t: { a: null } }).keys()]).toEqual(
      [],
    );
  });

  test("requires every value bound to one name to be the same", () => {
    const ids = {
      a: { $type: "string", $as: "lease" },
      b: { $pattern: "^l", $as: "lease" },
    };
    expect(match(ids, { a: "l1", b: "l1" }, "r")).toEqual([]);
    expect(match(ids, { a: "l1", b: "l2" }, "r")).toEqual([
      'r.b: expected "l1" as lease, got "l2"',
    ]);
  });

  test("sees no change in a record rewritten with its keys reordered", () => {
    const before = { t: { a: { x: 1, y: 2 } } };
    expect([...changes(before, { t: { a: { y: 2, x: 1 } } }).keys()]).toEqual(
      [],
    );
  });

  test("fails a grant whose stored lease is not the one the reply names", () => {
    const c = caseNamed("claim-granted");
    const honest = subjects([]);
    const observation = honest.invoke({
      route: "POST /v1/work/claim",
      clockMs: c.clockMs,
      state: structuredClone(c.given),
      caller: c.caller,
      body: structuredClone(c.request.body),
    });
    expect(judge(c.expect, c.given, observation)).toEqual([]);
    const leases = observation.state.leases ?? {};
    const swapped = {
      ...observation,
      state: {
        ...observation.state,
        leases: {
          ...leases,
          w7: { ...(leases.w7 as object), leaseId: "f".repeat(32) },
        },
      },
    };
    expect(judge(c.expect, c.given, swapped).join("\n")).toMatch(
      /state leases\/w7\.leaseId: expected "[0-9a-f]{32}" as lease, got "f{32}"/u,
    );
  });

  test("reads GitHub heading anchors", () => {
    expect(anchors("## `OP-HOST-04` — `work.claim` (`v: 1`)\n")).toEqual(
      new Set(["op-host-04--workclaim-v-1"]),
    );
  });
});

describe("the command", () => {
  test("exits 0 on the tree and 1 on a broken copy", () => {
    const ok = Bun.spawnSync(["bun", SCRIPT], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(ok, 0);
    expect(ok.stdout.toString()).toContain("OK");
    const dir = copyRoot();
    const path = join(dir, CASES_DIR, "host-claim.json");
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.cases[0].expect.reply.payload.attempt = 4;
    writeFileSync(path, JSON.stringify(record));
    const broken = Bun.spawnSync(["bun", SCRIPT, "--root", dir], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(broken, 1);
    expect(broken.stdout.toString()).toContain(
      "FAIL claim-granted: reply.payload.attempt: expected 4, got 3",
    );
  });
});
