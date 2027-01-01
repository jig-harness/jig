// Scope: a Hub that ends in the middle of a write of a topic: before the write
// is in the permanent log, after it is and before the Hub's own store has it,
// and after both, before the caller has the answer. Whatever the moment, the
// same call sent again ends in one row and one receipt. On SQLite, and on
// PostgreSQL where a test server is given.
import { describe, expect, test } from "bun:test";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  AGENT,
  ENGINES,
  everyCall,
  type Lead,
  led,
  openTopicHub,
  questions,
  reportOf,
  send,
  tokenOf,
} from "./hub-topic-write-fixture.ts";

type Moment = "before the log" | "after the log";

/** A log that stops answering at one append, as when the Hub's program ends
 * there. It says what an unreachable log says, so the Hub decides nothing more
 * until its next start. */
function endingLog() {
  let moment: Moment | undefined;
  return {
    endAt(next: Moment) {
      moment = next;
    },
    wrap: (log: HostedRecoveryLog): HostedRecoveryLog => ({
      ...log,
      async append(entry) {
        const at = moment;
        moment = undefined;
        if (at === "before the log") return { ok: false, code: "unavailable" };
        const appended = await log.append(entry);
        return at === undefined ? appended : { ok: false, code: "unavailable" };
      },
    }),
  };
}

describe.each(ENGINES)("on %s", (engine) => {
  test("each write ends in one row and one receipt, wherever the Hub stops", async () => {
    using scratch = enrollmentScratch();
    const ending = endingLog();
    await using opened = await openTopicHub(engine, scratch, {
      wrapLog: ending.wrap,
    });
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    let lead: Lead | undefined;
    let revision = 0;
    const given: number[] = [];
    for (const moment of ["before the log", "after the log"] as const)
      for (const act of [
        "create",
        "lead",
        "brief",
        "journal",
        "ask",
        "report",
      ]) {
        const key = `${moment.replaceAll(" ", "-")}`;
        const [kind, payload] =
          act === "create" || !lead
            ? ([
                "topic.write",
                { act: "create", title: moment, idempotencyKey: key },
              ] as const)
            : act === "ask"
              ? ([
                  "decision.ask",
                  {
                    ...led(lead),
                    questions: questions(5),
                    idempotencyKey: key,
                  },
                ] as const)
              : act === "report"
                ? ([
                    "topic.write",
                    reportOf(
                      lead,
                      {
                        answers: [1, 2, 3].map((number) => ({
                          number,
                          version: 1,
                          option: "a",
                        })),
                      },
                      `${key}-report`,
                    ),
                  ] as const)
                : (everyCall(lead, key).find(
                    ([, one]) => "act" in one && one.act === act,
                  ) ?? expect.unreachable());
        const entries = opened.log().entries.length;
        ending.endAt(moment);
        expect((await send(hub, headers, kind, payload)).status).toBe(503);
        expect(hub.hub.serving()).toBe(false);
        // Nothing is decided before the next start, and no reader is misled.
        expect((await send(hub, headers, kind, payload)).status).toBe(503);
        await hub.restart();
        const inLog = moment === "after the log" ? 1 : 0;
        expect(opened.log().entries).toHaveLength(entries + inLog);

        const answer = await send<Lead & { asked?: { number: number }[] }>(
          hub,
          headers,
          kind,
          payload,
        );
        expect({ moment, act, status: answer.status }).toEqual({
          moment,
          act,
          status: 200,
        });
        // Each reported answer is one step of the topic.
        const steps = act === "report" ? 3 : 1;
        revision = act === "create" ? 1 : revision + steps;
        expect(answer.payload.revision).toBe(revision);
        expect(opened.log().entries).toHaveLength(entries + 1);
        expect(
          await send<typeof answer.payload>(hub, headers, kind, payload),
        ).toEqual(answer);
        expect(opened.log().entries).toHaveLength(entries + 1);
        const { asked, ...receipt } = answer.payload;
        lead = act === "create" ? receipt : { ...lead, ...receipt };
        given.push(...(asked ?? []).map(({ number }) => number));
      }
    // Two topics, and in each the numbers from 1 to 5, once.
    expect(given).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]);
    // Of a report every answer is there, once, or none.
    const answers = await opened.rows("ask_answer");
    expect(answers.map(({ answer_no }) => Number(answer_no))).toEqual(
      Array.from({ length: 6 }, () => 1),
    );
    const names = (await opened.rows("ask_revision")).map(
      ({ text_object }) => text_object,
    );
    expect(new Set(names).size).toBe(10);
    expect(await opened.rows("topic")).toHaveLength(2);
    expect(
      (await opened.rows("topic_lead", "ended_ms IS NULL")).map(({ term }) =>
        Number(term),
      ),
    ).toEqual([2, 2]);
  }, 120_000);

  test("a refused call never stops the Hub", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const { payload: lead } = await send<Lead>(hub, headers, "topic.write", {
      act: "create",
      title: "Refusals",
      idempotencyKey: "create",
    });
    const entries = opened.log().entries.length;
    const refusals = [
      { ...lead, leadKey: "x".repeat(43) },
      { ...lead, revision: 7 },
      { ...lead, term: 9 },
      { ...lead, topicId: `topic_${"f".repeat(32)}` },
    ];
    // All at once, as many sessions would send them.
    const told = await Promise.all(
      refusals.flatMap((one, index) =>
        everyCall(one, `refused-${index}`)
          .filter(
            ([kind, payload]) =>
              kind !== "topic.read" &&
              // A wait names no revision, so another one refuses it nothing.
              !(kind === "topic.wait" && one.revision !== lead.revision) &&
              !(
                "act" in payload &&
                payload.act === "lead" &&
                one.topicId === lead.topicId &&
                one.revision === lead.revision
              ),
          )
          .map(([kind, payload]) => send(hub, headers, kind, payload)),
      ),
    );
    expect(new Set(told.map(({ status }) => status))).toEqual(
      new Set([404, 409]),
    );
    expect(hub.hub.serving()).toBe(true);
    expect(opened.log().entries).toHaveLength(entries);
    expect(
      (
        await send(hub, headers, "decision.ask", {
          ...led(lead),
          questions: questions(5),
          idempotencyKey: "good",
        })
      ).status,
    ).toBe(200);
  }, 60_000);

  test("of two sessions that write at once, one is told to read again", async () => {
    using scratch = enrollmentScratch();
    await using opened = await openTopicHub(engine, scratch);
    const { hub } = opened;
    const { headers } = await tokenOf(hub, AGENT);
    const { payload: lead } = await send<Lead>(hub, headers, "topic.write", {
      act: "create",
      title: "At once",
      idempotencyKey: "create",
    });
    const sent = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        send<{ asked?: { number: number }[]; code?: string }>(
          hub,
          headers,
          "decision.ask",
          {
            ...led(lead),
            questions: questions(2),
            // Two of them are one request that was sent twice.
            idempotencyKey: `at-once-${Math.max(index, 1)}`,
          },
        ),
      ),
    );
    const good = sent.filter(({ status }) => status === 200);
    expect([1, 2]).toContain(good.length);
    for (const { payload } of good)
      expect(payload.asked?.map(({ number }) => number)).toEqual([1, 2]);
    for (const { status, payload } of sent)
      if (status !== 200) expect(payload.code).toBe("stale-revision");
    expect(await opened.rows("ask")).toHaveLength(2);
  }, 60_000);
});
