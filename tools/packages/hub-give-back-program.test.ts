// Scope: giving a repository back and taking it again through the installed
// Hub's own commands, with a host at work and issues offered by their label.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { isHostBatchReply } from "../../packages/protocol/src/contract/entry.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { list } from "./hub-read-fixture.ts";
import { sendRequest } from "./hub-server-wire.ts";
import {
  issueDelivery,
  logIn,
  openSources,
  readHub,
  until,
  withoutRegistry,
} from "./hub-sources-fixture.ts";

const REPO = "example-owner/sample";
const REGISTRY = "example-owner/.jig-hub-authority";
/** The quarantine of a first start. */
const HOLD_MS = 360_000;
const labels = list([{ name: "pickup" }]);
const workId = (number: number) => `issue:github.com:1001:${number}`;
const issue = (number: number) => ({
  url: `https://github.com/${REPO}/issues/${number}`,
  title: "Sample issue",
});

test("one command gives a repository back once its attempt ended, and one takes it again", async () => {
  await withProgram(async (program) => {
    const { cwd, config, clock, run, serve, enrollment } = program;
    await using apis = await openSources(config.instanceId);
    apis.state.rest = (path) =>
      path === `repos/${REGISTRY}`
        ? Response.json({ message: "Not Found" }, { status: 404 })
        : undefined;
    const alone = withoutRegistry(cwd);
    const sources = {
      ...alone,
      github: { ...alone.github, pickupLabel: "pickup" },
    };
    const overrides = { sources, ...logIn(config) };
    run("provision", overrides);
    apis.open([{ labels }, { number: 13, labels }]);

    async function ask(path: string, kind: string, payload: object) {
      const enrolled = openEnrollmentState(
        join(cwd, "state"),
        config.instanceId,
      ).read();
      if (!enrolled) throw new Error("the host is not enrolled");
      const wall = { now: clock.now, sleep: () => Promise.resolve() };
      const message = { kind, v: 1, id: kind, payload };
      return await signedBy(enrolled, enrolled, wall, path, message)();
    }
    /** The host's next offer, and the cursor behind it. */
    async function offered(cursor: string | null) {
      const end = performance.now() + 20_000;
      for (;;) {
        const { status: _status, ...reply } = await ask(
          "/v1/feed",
          "host.feed",
          { cursor, waitMs: 1_000 },
        );
        if (!isHostBatchReply(reply))
          throw new Error(`no batch: ${JSON.stringify(reply)}`);
        const [event] = reply.payload.events;
        if (event?.kind === "work.offered")
          return { ...event.payload, cursor: reply.payload.cursor };
        if (performance.now() > end) throw new Error("nothing was offered");
      }
    }

    clock.set(-HOLD_MS);
    await serve(
      async ({ host, webhooks }) => {
        clock.set(0);
        /** GitHub tells of the issue, and the Hub reads it. */
        const tell = async (number: number) => {
          const reply = await sendRequest(new URL(webhooks), {
            path: "/webhooks/github",
            ...issueDelivery(`2026-12-16T11:00:${number}Z`, number),
          });
          expect(reply.status).toBe(202);
          await until("the read of the issue", () =>
            readHub(
              config.databasePath,
              (db) =>
                db
                  .query("SELECT 1 FROM source_item WHERE item=?")
                  .get(JSON.stringify(["1001", String(number)])) ?? undefined,
            ),
          );
        };
        const programs = enrollment(host, REPO);
        const { administer } = programs;
        const state = async () =>
          (await administer(["bind-source", "list"]))[0].state;
        expect(await administer(["give-back", REPO], 1)).toStartWith(
          "not-bound",
        );
        expect(await administer(["take-back", REPO], 1)).toStartWith(
          "not-bound",
        );
        await administer(["bind-source", "bind", REPO]);
        await programs.join();
        await tell(12);

        const offer = await offered(null);
        expect(offer.workId).toBe(workId(12));
        const granted = await ask("/v1/work/claim", "work.claim", {
          offerId: offer.offerId,
          workId: offer.workId,
          expectedEvidenceRevision: offer.evidenceRevision,
          evaluationGeneration: offer.evaluationGeneration,
          grantRevision: offer.grantRevision,
          idempotencyKey: "claim-1",
        });
        expect(granted).toMatchObject({ status: 200, kind: "work.granted" });
        const { leaseId } = granted.payload as { leaseId: string };

        const begun = (revision: number) =>
          until("the start of the give-back", () =>
            readHub(
              config.databasePath,
              (db) =>
                db
                  .query(
                    "SELECT 1 FROM event_record WHERE family='source-give-back' AND revision=?",
                  )
                  .get(revision) ?? undefined,
            ),
          );
        // A command that waits ends when its give-back is called off, and
        // begins no other one.
        const cancelled = administer(["give-back", REPO], 1);
        await begun(1);
        expect(await administer(["take-back", REPO])).toMatchObject({
          state: "served",
          changed: true,
        });
        expect(await cancelled).toContain("called-off: ");
        expect(await state()).toBe("served");

        // The command waits for the attempt, and nothing new starts meanwhile.
        const waiting = administer(["give-back", REPO]);
        await begun(3);
        expect(await state()).toBe("giving-back");
        // An issue that is labelled meanwhile waits.
        await tell(13);
        expect(await administer(["dispatch", `${REPO}#13`], 1)).toStartWith(
          "recovery-paused",
        );
        expect(
          await ask("/v1/lease/release", "lease.release", {
            idempotencyKey: "release-1",
            leaseId,
            workId: offer.workId,
            attempt: 1,
            reason: "completed",
          }),
        ).toMatchObject({ status: 200 });
        const done = {
          source: REPO,
          state: "given-back",
          authorityGeneration: 2,
          leftOpen: { pullRequests: [], issues: [issue(12), issue(13)] },
        };
        expect(await waiting).toEqual({ ...done, changed: true });
        expect(await administer(["give-back", REPO])).toEqual({
          ...done,
          changed: false,
        });
        expect(await state()).toBe("given-back");

        // Another dispatcher may be at work there now.
        const command = `take-back <configuration> ${REPO} --other-stopped`;
        expect(await administer(["bind-source", "bind", REPO], 1)).toContain(
          command,
        );
        expect(await administer(["take-back", REPO], 1)).toStartWith(
          "other-dispatcher: ",
        );
        expect(await state()).toBe("given-back");

        expect(
          await administer(["take-back", REPO, "--other-stopped"]),
        ).toEqual({
          source: REPO,
          state: "served",
          authorityGeneration: 3,
          changed: true,
        });
        expect((await offered(offer.cursor)).workId).toBe(workId(13));
      },
      { ...apis.start, overrides },
    );
  });
}, 90_000);
