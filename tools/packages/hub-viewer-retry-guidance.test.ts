import { expect, test } from "bun:test";
import { offerToRunner } from "../design/hub-storage-recovery-fixture.ts";
import { openFixture, send } from "./hub-viewer-fixture.ts";
import { holdNamed } from "./hub-viewer-requests.ts";

test("a refused retry tells a person how to release the stop on the work or at its source", async () => {
  const fx = await openFixture({ hubNow: () => 220 });
  try {
    const fetch = fx.handler();
    await offerToRunner(fx.hub());
    const stopped = await send(fetch, "stop", {
      scope: "drive",
      workId: "work-order",
      reason: "stop",
      idempotencyKey: "stop-1",
    });
    expect(stopped.status).toBe(200);
    const refusedRetry = await send(fetch, "retry", {
      workId: "work-order",
      attempt: 1,
      expectedEvidenceRevision: 1,
      idempotencyKey: "retry-before-release",
    });
    expect(refusedRetry.status).toBe(409);
    expect(refusedRetry.body.payload).toMatchObject({
      code: "work-stopped",
      reason: expect.stringContaining(
        "A person can find it with jig hub work show and lift it with jig hub work release --hold",
      ),
    });
    expect(refusedRetry.body.payload.reason).toContain(
      "Then reread the work and use jig hub work retry --attempt",
    );
    expect(
      await fx.hub().recordWorkControl({
        requestId: "target-wide",
        target: "target",
        action: "stop",
        actor: "administrator",
        revision: 1,
      }),
    ).toEqual({ ok: true, changed: true });
    const released = await send(fetch, "release", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "release-work-stop",
      holdId: holdNamed(stopped.body.payload.requestId),
    });
    expect(released.status).toBe(200);
    const retried = await send(fetch, "retry", {
      workId: "work-order",
      expectedEvidenceRevision: 1,
      idempotencyKey: "retry-blocked",
    });
    expect(retried.status).toBe(409);
    expect(retried.body.payload).toMatchObject({
      code: "work-stopped",
      reason: expect.stringContaining("A person must release it at its source"),
    });
  } finally {
    fx.close();
  }
});
