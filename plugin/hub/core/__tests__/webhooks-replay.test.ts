/**
 * A replay of recorded deliveries at 20 a second for a minute is
 * acknowledged within 1 second at the 99th percentile: 1,200 signed
 * deliveries through the real intake over `bun:sqlite`, the clock moving
 * 50 ms between them. `tools/hub/webhook-replay.ts` measures the same
 * against a running hub in real time.
 */
import { afterEach, expect, test } from "bun:test";
import {
  githubHeaders,
  type IntakeHarness,
  intakeHarness,
} from "./webhook-harness.ts";

const RATE = 20;
const SECONDS = 60;

let harness: IntakeHarness;
afterEach(() => harness.close());

test("1,200 deliveries at 20 a second are each acknowledged within 1 second at p99", async () => {
  harness = intakeHarness();
  const encoder = new TextEncoder();
  const recorded = await Promise.all(
    Array.from({ length: RATE * SECONDS }, async (_, n) => {
      const body = encoder.encode(
        JSON.stringify({
          action: "completed",
          check_run: { id: n, conclusion: "success" },
          repository: { full_name: `acme/repo-${n % 7}` },
        }),
      );
      return {
        body,
        headers: await githubHeaders(
          body,
          `d-${n}`,
          "github-secret",
          "check_run",
        ),
      };
    }),
  );
  const took: number[] = [];
  for (const delivery of recorded) {
    const started = performance.now();
    const answered = await harness.send(
      "github",
      delivery.body,
      delivery.headers,
    );
    took.push(performance.now() - started);
    expect(answered.status).toBe(202);
    harness.ports.advance(1000 / RATE);
  }
  took.sort((a, b) => a - b);
  const p99 = took[Math.ceil(took.length * 0.99) - 1] as number;
  expect(p99).toBeLessThan(1000);
  expect(harness.rows("webhook_deliveries")).toHaveLength(RATE * SECONDS);
});
