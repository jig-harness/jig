export type ReadyCheck = { name: string; status?: string; state?: string };
const RE = /(^| )[1-9]\d* checks? that (isn|aren)'t required failed(\.$|: )/;
export function cleanCheckName(raw: string): string {
  const a = raw.replace(/[^A-Za-z0-9 ._():+/-]+/g, "?").trim();
  const s = a.replace(/ +|\/+/g, (m) => m[0] ?? " ");
  const h = s.slice(0, 40).trimEnd();
  return /[^? ]/.test(h) ? (s.length > 40 ? `${h}…` : h) : "";
}
export function checkNote(list: readonly ReadyCheck[] = [], s?: string | null) {
  const bad = list.filter((c) => (c.status ?? c.state)?.startsWith("fail"));
  const wait = list.some((c) => (c.status ?? c.state) === "pending");
  if (!bad.length && (s !== "UNSTABLE" || wait)) return;
  const n = bad.length || 1;
  const ns = bad.map((c) => cleanCheckName(c.name)).filter(Boolean);
  const out = ns.slice(0, 3).map((x) => `“${x}”`);
  if (ns.length < n && out.length < 3) out.push("name unknown");
  if (ns.length && n > out.length) out.push(`and ${n - out.length} more`);
  const l = `${n} ${n === 1 ? "check that isn't" : "checks that aren't"} required failed`;
  return [`${l}: ${out.join(", ")}.`, `${l}.`] as const;
}
export const checkNoteIn = (r = "") =>
  r.endsWith(".") ? r.slice(RE.exec(r)?.index ?? r.length).trimStart() : "";
