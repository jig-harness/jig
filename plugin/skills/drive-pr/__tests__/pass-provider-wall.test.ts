import { describe, expect, test } from "bun:test";
import { observeProviderWall } from "../scripts/lib/driver/pass-provider-wall.ts";

function event(type: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, sessionID: "ses_example01", ...fields });
}

describe("OpenCode provider walls read from the pass stream", () => {
  test("reads a rate limit and its retry delay from fragmented output", () => {
    const observer = observeProviderWall("opencode");
    const line = event("error", {
      error: { type: "provider.rate-limit", status: 429, retryAfterMs: 45_000 },
    });
    observer.observe("stderr", Buffer.from(line.slice(0, 40)));
    observer.observe("stderr", Buffer.from(`${line.slice(40)}\n`));
    const block = observer.finish();
    expect(block).toMatchObject({
      vendor: "opencode",
      window: "rate-limited",
      source: "the pass's standard error",
    });
    expect(block?.resetAt?.epochMilliseconds).toBe(
      (block?.observedAt.epochMilliseconds ?? 0) + 45_000,
    );
  });

  test("reads a credit refusal from an unterminated line", () => {
    const observer = observeProviderWall("opencode");
    observer.observe(
      "stdout",
      Buffer.from(event("error", { error: { type: "provider.quota" } })),
    );
    expect(observer.finish()).toMatchObject({
      vendor: "opencode",
      window: "too-costly",
      resetAt: null,
    });
  });

  test.each(["step_start", "step_finish", "text"])(
    "classifies a credential refusal after %s by whether the model has responded",
    (type) => {
      const observer = observeProviderWall("opencode");
      observer.observe("stdout", Buffer.from(`${event(type)}\n`));
      observer.observe(
        "stderr",
        Buffer.from(event("error", { error: { type: "provider.auth" } })),
      );
      if (type === "step_start") {
        expect(observer.finish()).toMatchObject({
          vendor: "opencode",
          window: "unauthorized",
          resetAt: null,
        });
      } else {
        expect(observer.finish()).toBeNull();
      }
    },
  );

  test("clears a startup credential refusal when the model responds", () => {
    const observer = observeProviderWall("opencode");
    const lines = [
      event("error", { error: { type: "provider.auth" } }),
      event("text"),
      event("error", { error: { type: "unknown" } }),
    ];
    observer.observe("stdout", Buffer.from(`${lines.join("\n")}\n`));
    expect(observer.finish()).toBeNull();
  });

  test("preserves a usage refusal when a startup credential refusal clears", () => {
    const observer = observeProviderWall("opencode");
    const lines = [
      event("error", { error: { type: "provider.rate-limit" } }),
      event("error", { error: { type: "provider.auth" } }),
      event("text"),
    ];
    observer.observe("stdout", Buffer.from(`${lines.join("\n")}\n`));
    expect(observer.finish()).toMatchObject({ window: "rate-limited" });
  });
});
