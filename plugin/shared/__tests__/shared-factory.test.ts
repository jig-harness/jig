/**
 * Seam 1 (`records.shared` factory) and Seam 3 (`SharedTarget` / `SharedStage`
 * pickup work keys): the factory selects `SharedRecords` by medium and refuses
 * unknown media as an `Outcome`, pull-request and pickup work-key targets both
 * work, single-host repositories on the forge medium pay zero reads and zero
 * writes for pickup targets, and no caller outside `shared-forge.ts` imports
 * `forgeShared` or `sharedClaimsFrom` directly.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  fakeForge,
  forgeComment,
} from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { ok } from "../outcome.ts";
import { claimBody } from "../records/forge-claims.ts";
import {
  FOLLOWUP_CLAIM,
  LAUNCH_CLAIM,
  launchClaim,
  manualClaim,
} from "../records/launch-claims.ts";
import {
  isPickupTarget,
  isPullTarget,
  type LaunchDraft,
  type PickupLaunchDraft,
  SHARED_MEDIA,
  type SharedOp,
  type SharedStage,
  type SharedTarget,
  sharedTargetName,
} from "../records/shared.ts";
import { openSharedRecords } from "../records/shared-factory.ts";

const PLUGIN = join(import.meta.dir, "..", "..");
const FACTORY = join(PLUGIN, "shared", "records", "shared-factory.ts");
const WRITER = { host: "sha256:0123456789abcdef" };

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name === "__tests__" || name === "vendor") continue;
      out.push(...walkTs(full));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("records.shared factory (Seam 1)", () => {
  it("defaults omitted media to forge and accepts explicit forge", () => {
    expect(SHARED_MEDIA).toEqual(["forge"]);

    const omitted = openSharedRecords(undefined, { login: "drive-bot" });
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect(omitted.value.medium).toBe("forge");

    const explicit = openSharedRecords("forge", { login: "drive-bot" });
    expect(explicit.ok).toBe(true);
    if (explicit.ok) expect(explicit.value.medium).toBe("forge");
  });

  it("refuses unknown media as an Outcome failure without throwing", () => {
    for (const bad of ["hub", "memory", "", 42]) {
      const opened = openSharedRecords(bad, { login: "drive-bot" });
      expect(opened.ok).toBe(false);
      if (!opened.ok) {
        expect(opened.failure.code).toBe("unknown-medium");
        expect(opened.failure.reason).toContain("records.shared");
        expect(opened.failure.reason).toContain(String(bad));
      }
    }
  });

  it("parses cached comments through readComments without making forge calls", async () => {
    const ops: SharedOp[] = [];
    const driveDraft: LaunchDraft = {
      stage: "drive",
      pr: 42,
      run: "tick",
      action: "rearm",
      record: "20261105T090000Z-aaaaaaaa",
      host: "sha256:aaaaaaaaaaaaaaaa",
      owner: true,
      facts: "generation 1, exit 16",
      writer: WRITER,
    };
    const driveBody = claimBody(
      LAUNCH_CLAIM,
      launchClaim(driveDraft, 1, "2026-11-05T09:00:00.000Z"),
    );
    const followupBody = claimBody(
      FOLLOWUP_CLAIM,
      manualClaim(false, { pr: 42, writer: WRITER }),
    );
    let commentReads = 0;
    const opened = openSharedRecords("forge", {
      login: "drive-bot",
      record: (op) => ops.push(op),
      readComments: async () => {
        commentReads += 1;
        return ok([
          forgeComment(10, driveBody, "drive-bot", "MEMBER"),
          forgeComment(11, followupBody, "drive-bot", "MEMBER"),
        ]);
      },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const drives = await opened.value.list(
      { repo: "acme/web", pr: 42 },
      "drive",
    );
    expect(drives.ok).toBe(true);
    if (drives.ok) {
      expect(drives.value).toHaveLength(1);
      expect(drives.value[0]?.id).toBe(10);
      expect(drives.value[0]?.stage).toBe("drive");
    }

    const followups = await opened.value.list(
      { repo: "acme/web", pr: 42 },
      "followup",
    );
    expect(followups.ok).toBe(true);
    if (followups.ok) {
      expect(followups.value).toHaveLength(1);
      expect(followups.value[0]?.id).toBe(11);
      expect(followups.value[0]?.stage).toBe("followup");
    }

    expect(commentReads).toBe(2);
    expect(ops).toEqual([
      { op: "list", target: "PR #42", ok: true },
      { op: "list", target: "PR #42", ok: true },
    ]);
  });

  it("keeps forgeShared and sharedClaimsFrom out of every caller outside shared/records", () => {
    const records = join(PLUGIN, "shared", "records");
    const callers = walkTs(PLUGIN).filter(
      (file) => !file.startsWith(`${records}${sep}`),
    );
    const directImports: string[] = [];
    for (const file of callers) {
      const text = readFileSync(file, "utf8");
      if (
        /\bfrom\s+["'][^"']*shared-forge\.ts["']/.test(text) ||
        /\bimport\s*\(\s*["'][^"']*shared-forge\.ts["']/.test(text) ||
        /\bforgeShared\s*\(/.test(text) ||
        /\bsharedClaimsFrom\s*\(/.test(text)
      ) {
        directImports.push(relative(PLUGIN, file));
      }
    }
    expect(directImports).toEqual([]);
  });
});

describe("SharedTarget and SharedStage pickup work keys (Seam 3)", () => {
  it("distinguishes pull-request targets from pickup work-key targets", () => {
    const pull: SharedTarget = { repo: "acme/web", pr: 42 };
    const pickup: SharedTarget = { repo: "acme/web", item: "ENG-42" };
    const stages: SharedStage[] = ["drive", "followup", "pickup"];

    expect(stages).toContain("pickup");
    expect(isPullTarget(pull)).toBe(true);
    expect(isPickupTarget(pull)).toBe(false);
    expect(sharedTargetName(pull)).toBe("PR #42");

    expect(isPullTarget(pickup)).toBe(false);
    expect(isPickupTarget(pickup)).toBe(true);
    expect(sharedTargetName(pickup)).toBe("item ENG-42");
  });

  it("incurs zero forge reads and zero forge writes for pickup work keys on the forge medium", async () => {
    const forge = fakeForge([]);
    try {
      const code = `
const { openSharedRecords } = await import(${JSON.stringify(FACTORY)});
const ops = [];
const opened = openSharedRecords("forge", {
  login: "drive-bot",
  record: (op) => ops.push(op),
});
if (!opened.ok) throw new Error(opened.failure.reason);
const shared = opened.value;
const target = { repo: "acme/web", item: "#3216" };
const draft = {
  stage: "pickup",
  item: "#3216",
  run: "tick",
  action: "pickup",
  record: "20261214T090000Z-aaaaaaaa",
  host: "sha256:aaaaaaaaaaaaaaaa",
  owner: true,
  writer: ${JSON.stringify(WRITER)},
};
const listed = await shared.list(target, "pickup");
const repoList = await shared.listRepository("acme/web", [1, 2], "pickup");
const claimed = await shared.claim(target, draft);
const checked = await shared.check(target, "pickup", claimed.ok && claimed.value.kind === "holds" ? claimed.value.id : 0);
const ended = await shared.end(target, "pickup", 0, { state: "ended", at: "2026-12-14T09:05:00.000Z", exit: 0, outcome: null });
const released = await shared.release(target, 0);
console.log(JSON.stringify({
  listed,
  repoListedSize: repoList.size,
  claimed,
  checked,
  ended,
  released,
  ops,
}));
`;
      const proc = Bun.spawn([process.execPath, "-e", code], {
        cwd: forge.repo,
        env: forge.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 0);
      const out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "null");
      expect(out.listed).toEqual({ ok: true, value: [] });
      // A pickup claim is keyed by its item, so no pull request carries one.
      expect(out.repoListedSize).toBe(0);
      expect(out.claimed).toEqual({
        ok: true,
        value: { kind: "holds", id: 0, attempt: 1 },
      });
      expect(out.checked.ok).toBe(true);
      expect(out.checked.value.verdict).toBe("holds");
      expect(out.ended).toEqual({ ok: true, value: undefined });
      expect(out.released).toEqual({ ok: true, value: undefined });
      expect(out.ops).toEqual([]);
      // Zero calls to fake gh at all — zero reads and zero writes.
      expect(forge.calls()).toEqual([]);
    } finally {
      forge.close();
    }
  });

  it("refuses mismatched pickup targets on pull-request stages as Outcome failures", async () => {
    const opened = openSharedRecords("forge", { login: "drive-bot" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const shared = opened.value;
    const pickupTarget: SharedTarget = { repo: "acme/web", item: "ENG-42" };
    const driveDraft: LaunchDraft = {
      stage: "drive",
      pr: 42,
      run: "tick",
      action: "rearm",
      record: "20261105T090000Z-aaaaaaaa",
      host: "sha256:aaaaaaaaaaaaaaaa",
      owner: true,
      writer: WRITER,
    };
    const pickupDraft: PickupLaunchDraft = {
      stage: "pickup",
      item: "ENG-42",
      run: "tick",
      action: "pickup",
      record: "20261105T090000Z-aaaaaaaa",
      host: "sha256:aaaaaaaaaaaaaaaa",
      owner: true,
      writer: WRITER,
    };

    const listed = await shared.list(pickupTarget, "drive");
    expect(listed.ok).toBe(false);

    const claimed = await shared.claim(pickupTarget, driveDraft);
    expect(claimed.ok).toBe(false);

    const checked = await shared.check(pickupTarget, "followup", 1);
    expect(checked.ok).toBe(false);

    const ended = await shared.end(pickupTarget, "drive", 1, {
      state: "ended",
      at: "2026-12-14T09:05:00.000Z",
      exit: 0,
      outcome: null,
    });
    expect(ended.ok).toBe(false);

    // A pickup draft on a pickup target succeeds cleanly with no side effects.
    const okPickup = await shared.claim(pickupTarget, pickupDraft);
    expect(okPickup.ok).toBe(true);
  });

  it("refuses pull-request targets on the pickup stage as Outcome failures", async () => {
    const opened = openSharedRecords("forge", { login: "drive-bot" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const shared = opened.value;
    const pullTarget: SharedTarget = { repo: "acme/web", pr: 42 };
    const pickupDraft: LaunchDraft = {
      stage: "pickup",
      item: "ENG-42",
      run: "tick",
      action: "pickup",
      record: "20261105T090000Z-aaaaaaaa",
      host: "sha256:aaaaaaaaaaaaaaaa",
      owner: true,
      writer: WRITER,
    };

    const listed = await shared.list(pullTarget, "pickup");
    expect(listed.ok).toBe(false);

    const claimed = await shared.claim(pullTarget, pickupDraft);
    expect(claimed.ok).toBe(false);

    const checked = await shared.check(pullTarget, "pickup", 1);
    expect(checked.ok).toBe(false);

    const ended = await shared.end(pullTarget, "pickup", 1, {
      state: "ended",
      at: "2026-12-14T09:05:00.000Z",
      exit: 0,
      outcome: null,
    });
    expect(ended.ok).toBe(false);
  });
});
