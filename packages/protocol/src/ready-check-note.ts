export type Check = { name: string; status?: string; state?: string };
const NOTE =
  /(?:^| )(Ready to merge\. (?:One check failed that isn't required: .+?|(?:\d+) checks failed that aren't required: .+?|[Aa] check failed that isn't required, and its name is not known)\.)(?=$| History coverage: | — (?:PR #\d+|pull:\S+))/;
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string) => flat(s).replace(/^(.{39}).{2,}$/u, "$1…");
export function readyCheckNote(list?: readonly Check[], state?: string | null) {
  const bad = list?.filter((c) => (c.status ?? c.state)?.startsWith("fail"));
  const pend = list?.some((c) => (c.status ?? c.state) === "pending");
  if (!bad?.length && (state !== "UNSTABLE" || pend)) return undefined;
  const n = [...new Set((bad ?? []).map((c) => clip(c.name)).filter(Boolean))];
  const body = !n.length
    ? "A check failed that isn't required, and its name is not known."
    : n.length === 1
      ? `One check failed that isn't required: ${n[0]}.`
      : `${n.length} checks failed that aren't required: ${n.slice(0, 3).join(", ")}${n.length > 3 ? `, and ${n.length - 3} more` : ""}.`;
  return `Ready to merge. ${body}`;
}
export const readyCheckNoteIn = (s?: string) => NOTE.exec(s ?? "")?.[1];
