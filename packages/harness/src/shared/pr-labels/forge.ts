/**
 * The pull request state label's forge side, through `ghCall`'s deadline:
 * the labels and head of a pull request on `slug`, and their edit, shared by
 * the drive and the follow-up.
 */
import { attempt, failed, ok } from "../../../../../plugin/shared/outcome.ts";
import { forge } from "../drive/forge.ts";
import type { OwnForge } from "./write.ts";

/** The labels and head of a pull request on `slug`, and their edit, through the governed transport. */
export function labelForge(slug: string): OwnForge {
  return {
    async labels(pr) {
      const r = await forge([
        "pr",
        "view",
        String(pr),
        "--repo",
        slug,
        "--json",
        "labels,headRefOid",
      ]);
      if (!r.ok)
        return failed("unreadable", `its labels did not read: ${r.why}`);
      const parsed = attempt("unreadable", "its labels did not read", () =>
        JSON.parse(r.stdout),
      );
      if (!parsed.ok) return parsed;
      const value = parsed.value as { labels?: unknown; headRefOid?: unknown };
      if (!Array.isArray(value.labels))
        return failed("unreadable", "its labels did not read: no label list");
      const names = value.labels.map(
        (l) => (l as { name?: unknown } | null)?.name,
      );
      if (!names.every((n): n is string => typeof n === "string"))
        return failed(
          "unreadable",
          "its labels did not read: a label has no name",
        );
      const labels = names;
      return ok(
        typeof value.headRefOid === "string"
          ? { labels, head: value.headRefOid }
          : { labels },
      );
    },
    async edit(pr, add, remove) {
      // `gh pr edit` applies additions and removals in independent goroutines:
      // a refused addition can leave the removal applied, dropping the state
      // the pull request carried. Add first, and remove only once the
      // additions succeeded.
      if (add.length > 0) {
        const r = await forge([
          "pr",
          "edit",
          String(pr),
          "--repo",
          slug,
          ...add.flatMap((l) => ["--add-label", l]),
        ]);
        if (!r.ok) return failed("refused", r.why);
      }
      if (remove.length > 0) {
        const r = await forge([
          "pr",
          "edit",
          String(pr),
          "--repo",
          slug,
          ...remove.flatMap((l) => ["--remove-label", l]),
        ]);
        if (!r.ok) return failed("refused", r.why);
      }
      return ok(undefined);
    },
  };
}
