import { expect, test } from "bun:test";
import { viewerLimiter } from "../limit.ts";

const NOW = 1_800_000_000_000;

function admitted(result: ReturnType<ReturnType<typeof viewerLimiter>>) {
  if (typeof result !== "function") throw new Error(result.reason);
  return result;
}

test("polls leave 32 slots for other requests, and the total stays at 128", () => {
  const admit = viewerLimiter(() => NOW);
  const polls: (() => void)[] = [];
  for (let viewer = 0; viewer < 12; viewer++)
    for (let poll = 0; poll < 8; poll++)
      polls.push(admitted(admit(`viewer-${viewer}`, true)));
  const late = admit("late", true);
  expect(late).toMatchObject({ code: "hub-busy", retryMs: 2_000 });
  for (let index = 0; index < 32; index++) admitted(admit("operator"));
  expect(admit("operator")).toMatchObject({ code: "hub-busy" });

  polls[0]?.();
  admitted(admit("late", true));
  expect(admit("operator")).toMatchObject({ code: "hub-busy" });
});

test("a refused poll does not spend the viewer's minute budget", () => {
  const admit = viewerLimiter(() => NOW);
  for (let poll = 0; poll < 8; poll++) admitted(admit("viewer", true));
  for (let refused = 0; refused < 300; refused++)
    expect(admit("viewer", true)).toMatchObject({
      code: "rate-limited",
      retryMs: 2_000,
    });
  for (let request = 8; request < 240; request++) admitted(admit("viewer"))();
  expect(admit("viewer")).toMatchObject({
    code: "rate-limited",
    retryMs: 60_000,
  });
});
