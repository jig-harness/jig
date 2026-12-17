import { configureSync, getLogger } from "@logtape/logtape";
import { Defect, failed, type Outcome } from "./outcome.ts";

configureSync({
  sinks: {
    json: ({ properties }) => {
      process.stderr.write(`${JSON.stringify(properties)}\n`);
    },
    faulty: () => {
      throw new Defect("trial-only-private-value");
    },
    diagnostic: () => {
      process.stderr.write('{"name":"logging-failed"}\n');
    },
  },
  loggers: [
    { category: "hub", sinks: ["json"] },
    { category: "fault", sinks: ["faulty"] },
    {
      category: ["logtape", "meta"],
      lowestLevel: "warning",
      sinks: ["diagnostic"],
    },
  ],
});

// Only the closed fixture inputs stand in for validated, hub-minted context.
type Context = { traceId: string; spanId: string };
type Result = Outcome<void, "deadline-passed" | "unavailable">;

async function report(context: Context, result: Result, resume: Promise<void>) {
  const logger = getLogger("hub").with({
    traceId: context.traceId,
    spanId: context.spanId,
  });
  await resume;
  if (!result.ok) {
    logger.warn("hub.job.failed", {
      name: "hub.job.failed",
      code: result.failure.code,
    });
  }
}

const canary = "trial-only-private-value";
const first = {
  traceId: "1".repeat(32),
  spanId: "a".repeat(16),
  authorization: canary,
  body: { text: canary },
};
const second = {
  traceId: "2".repeat(32),
  spanId: "b".repeat(16),
  token: canary,
};
const gate = Promise.withResolvers<void>();
const waiting = report(
  first,
  failed("unavailable", canary, new Error(canary)),
  gate.promise,
);
await report(
  second,
  failed("deadline-passed", canary, { stack: canary }),
  Promise.resolve(),
);
gate.resolve();
await waiting;
getLogger("fault").warn("hub.job.failed");
process.stdout.write('{"done":true}\n');
