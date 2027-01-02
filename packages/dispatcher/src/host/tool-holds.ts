// Scope: holds for a runner that cannot start its tool, or a tool that blocks
// the whole tested installation. Holds outlive the attempt that discovers them.
import { join } from "node:path";
import { writeIfTaken } from "../disk-refusal.ts";
import { readPrivate, writePrivate } from "../private-file.ts";
import type { Refused } from "./slot.ts";

type Hold = {
  readonly scope: "selected" | "installation";
  readonly name: string;
  readonly retryAtMs: number;
};

const keyOf = ({ scope, name }: Hold) => `${scope}:${name}`;
export const TOOL_RETRY_MS = 5 * 60_000;

export function openToolHolds(
  inForce: () => string,
  storage: { state: string; instance: string } | undefined,
  now: () => number,
  log: (event: string, detail: object) => void,
  changed: () => void,
) {
  const file =
    storage && join(storage.state, `${storage.instance}.tool-holds.json`);
  let release = inForce();
  const text = file && readPrivate(file);
  const saved: { release: string; holds: Hold[] } | undefined = text
    ? JSON.parse(text)
    : undefined;
  const holds = new Map(
    (saved && saved.release === release ? saved.holds : []).map((hold) => [
      keyOf(hold),
      hold,
    ]),
  );
  let installationRetryAt = Math.max(
    ...[...holds.values()]
      .filter(({ scope }) => scope === "installation")
      .map(({ retryAtMs }) => retryAtMs),
  );

  function write() {
    if (file)
      writeIfTaken(() =>
        writePrivate(
          file,
          JSON.stringify({ release, holds: [...holds.values()] }),
        ),
      );
    changed();
  }

  /** What an earlier release could not start says nothing of this one. */
  function noticeRelease() {
    const name = inForce();
    if (name === "" || name === release) return;
    release = name;
    if (holds.size === 0) return;
    holds.clear();
    installationRetryAt = -Infinity;
    write();
  }

  return {
    learn({ runner, installationTool, retryAtMs, reason }: Refused) {
      const name = installationTool ?? runner;
      if (!name || retryAtMs === undefined || retryAtMs <= now()) return;
      const hold: Hold = {
        scope: installationTool ? "installation" : "selected",
        name,
        retryAtMs,
      };
      const key = keyOf(hold);
      const prior = holds.get(key);
      if (prior && prior.retryAtMs > now()) return;
      holds.set(key, hold);
      if (installationTool)
        installationRetryAt = Math.max(installationRetryAt, retryAtMs);
      write();
      log(installationTool ? "installation-tool-skipped" : "runner-skipped", {
        ...(installationTool ? { tool: name } : { runner: name }),
        why: "tool",
        reason,
        until: Temporal.Instant.fromEpochMilliseconds(retryAtMs).toString(),
      });
    },
    retryAt(runner: string) {
      const next = Math.max(
        installationRetryAt,
        holds.get(`selected:${runner}`)?.retryAtMs ?? -Infinity,
      );
      return next > now() ? next : undefined;
    },
    report(enabled: ReadonlySet<string>) {
      const at = now();
      return [...holds.values()].filter(
        ({ scope, name, retryAtMs }) =>
          retryAtMs > at && (scope === "installation" || enabled.has(name)),
      );
    },
    needsCheck: () => holds.size > 0,
    lookAgain() {
      noticeRelease();
      const at = now();
      let expired = false;
      for (const [key, hold] of holds) {
        if (at < hold.retryAtMs) continue;
        holds.delete(key);
        log("runner-tool-recheck", hold);
        expired = true;
      }
      if (expired) write();
    },
  };
}
