import { describe, expect, it } from "bun:test";
import {
  processSettings,
  sessionLimitProperties,
} from "../lib/runtime/process-environment.ts";

function properties(value: unknown): string[] {
  const settings = processSettings(value);
  if (!settings.ok) throw new Error(settings.failure.reason);
  return sessionLimitProperties(settings.value);
}

describe("a process session's resource limits", () => {
  it("caps a session's tasks when the machine file names no limit", () => {
    expect(properties(undefined)).toEqual(["--property=TasksMax=8192"]);
    expect(properties({})).toEqual(["--property=TasksMax=8192"]);
  });

  it("takes the machine file's task and memory limits", () => {
    expect(properties({ tasks_max: 2048, memory_max: "32G" })).toEqual([
      "--property=TasksMax=2048",
      "--property=MemoryMax=32G",
    ]);
    expect(properties({ tasks_max: "infinity", memory_max: "50%" })).toEqual([
      "--property=TasksMax=infinity",
      "--property=MemoryMax=50%",
    ]);
  });

  it.each([
    ["tasks_max", 0],
    ["tasks_max", 1.5],
    ["tasks_max", "many"],
    ["memory_max", 0],
    ["memory_max", "32 GB"],
    ["memory_max", "0G"],
  ])("refuses process.%s: %p", (key, value) => {
    const settings = processSettings({ [key]: value });
    expect(settings.ok).toBe(false);
    if (!settings.ok)
      expect(settings.failure.reason).toContain(`process.${key}`);
  });
});
